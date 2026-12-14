import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  principalPermissionGrants,
  projectBindings,
  projectCategories,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { clearMembershipReadCacheForDb } from "../services/membership-read-cache.js";
import {
  authorizationService,
  type AuthorizationAction,
  type AuthorizationActor,
  type AuthorizationResource,
} from "../services/authorization.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

async function createCompany(db: Db) {
  return db
    .insert(companies)
    .values({ name: `Project visibility authz ${randomUUID()}`, issuePrefix: `PA${randomUUID().slice(0, 6).toUpperCase()}` })
    .returning()
    .then((rows) => rows[0]!);
}

async function createMember(db: Db, companyId: string, membershipRole: string, userId = `user-${randomUUID()}`) {
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole,
  });
  return userId;
}

async function grantProjectsAccess(db: Db, companyId: string, userId: string, scope: Record<string, unknown> | null) {
  await db.insert(principalPermissionGrants).values({
    companyId,
    principalType: "user",
    principalId: userId,
    permissionKey: "projects:access",
    scope,
    grantedByUserId: null,
  });
}

async function createProject(db: Db, companyId: string, categoryId: string | null) {
  return db
    .insert(projects)
    .values({ companyId, name: `Project ${randomUUID()}`, categoryId })
    .returning()
    .then((rows) => rows[0]!);
}

async function createIssue(db: Db, companyId: string, projectId: string | null) {
  return db
    .insert(issues)
    .values({ companyId, title: `Issue ${randomUUID()}`, status: "todo", priority: "medium", projectId })
    .returning()
    .then((rows) => rows[0]!);
}

async function createAgent(db: Db, companyId: string, boundProjectId: string | null) {
  const agent = await db
    .insert(agents)
    .values({
      companyId,
      name: `Agent ${randomUUID()}`,
      role: "engineer",
      permissions: {},
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    })
    .returning()
    .then((rows) => rows[0]!);
  if (boundProjectId) {
    await db.insert(projectBindings).values({
      companyId,
      projectId: boundProjectId,
      targetType: "agent",
      targetId: agent.id,
      createdByUserId: "test",
    });
  }
  return agent;
}

function issueResource(issue: { id: string; companyId: string; projectId: string | null }): AuthorizationResource {
  return {
    type: "issue",
    companyId: issue.companyId,
    issueId: issue.id,
    projectId: issue.projectId,
    parentIssueId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    status: "todo",
  };
}

describeEmbeddedPostgres("project visibility in decideBase", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  let fixture!: Awaited<ReturnType<typeof seed>>;

  async function seed() {
    const company = await createCompany(db);
    const sales = await db.insert(projectCategories).values({ companyId: company.id, name: "Sales" }).returning().then((r) => r[0]!);
    const delivery = await db.insert(projectCategories).values({ companyId: company.id, name: "Delivery" }).returning().then((r) => r[0]!);
    const salesProject = await createProject(db, company.id, sales.id);
    const deliveryProject = await createProject(db, company.id, delivery.id);

    const ownerId = await createMember(db, company.id, "owner");
    const adminId = await createMember(db, company.id, "admin");
    const orgOperatorId = await createMember(db, company.id, "operator");
    await grantProjectsAccess(db, company.id, orgOperatorId, null);
    const orgViewerId = await createMember(db, company.id, "viewer");
    await grantProjectsAccess(db, company.id, orgViewerId, null);
    const salesOperatorId = await createMember(db, company.id, "operator");
    await grantProjectsAccess(db, company.id, salesOperatorId, { categoryIds: [sales.id] });

    return {
      company,
      salesProject,
      deliveryProject,
      salesIssue: await createIssue(db, company.id, salesProject.id),
      deliveryIssue: await createIssue(db, company.id, deliveryProject.id),
      unboundIssue: await createIssue(db, company.id, null),
      salesAgent: await createAgent(db, company.id, salesProject.id),
      deliveryAgent: await createAgent(db, company.id, deliveryProject.id),
      unboundAgent: await createAgent(db, company.id, null),
      ownerId,
      adminId,
      orgOperatorId,
      orgViewerId,
      salesOperatorId,
    };
  }

  function sessionActor(userId: string): AuthorizationActor {
    return { type: "board", userId, source: "session" };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-authz-project-visibility-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(async () => {
    fixture = await seed();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.delete(projectBindings);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(projects);
    await db.delete(projectCategories);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  describe("sales-only operator under enforce", () => {
    beforeEach(() => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    });

    async function decide(action: AuthorizationAction, resource: AuthorizationResource) {
      return authorizationService(db).decide({ actor: sessionActor(fixture.salesOperatorId), action, resource });
    }

    it("denies issue:read on a Delivery issue and allows unbound and Sales issues", async () => {
      await expect(decide("issue:read", issueResource(fixture.deliveryIssue))).resolves.toMatchObject({
        allowed: false,
        reason: "deny_project_visibility",
      });
      await expect(decide("issue:read", issueResource(fixture.unboundIssue))).resolves.toMatchObject({
        allowed: true,
        reason: "allow_simple_company_member",
      });
      await expect(decide("issue:read", issueResource(fixture.salesIssue))).resolves.toMatchObject({
        allowed: true,
        reason: "allow_simple_company_member",
      });
    });

    it("looks up the issue's project when the resource omits projectId", async () => {
      await expect(decide("issue:read", {
        type: "issue",
        companyId: fixture.company.id,
        issueId: fixture.deliveryIssue.id,
      })).resolves.toMatchObject({ allowed: false, reason: "deny_project_visibility" });
    });

    it("denies project:read on a Delivery project and allows a Sales project", async () => {
      await expect(decide("project:read", {
        type: "project",
        companyId: fixture.company.id,
        projectId: fixture.deliveryProject.id,
      })).resolves.toMatchObject({ allowed: false, reason: "deny_project_visibility" });
      await expect(decide("project:read", {
        type: "project",
        companyId: fixture.company.id,
        projectId: fixture.salesProject.id,
      })).resolves.toMatchObject({ allowed: true });
    });

    it("denies agent:read on a Delivery-bound agent and allows unbound and Sales-bound agents", async () => {
      const agentResource = (agentId: string): AuthorizationResource => ({
        type: "agent",
        companyId: fixture.company.id,
        agentId,
      });
      await expect(decide("agent:read", agentResource(fixture.deliveryAgent.id))).resolves.toMatchObject({
        allowed: false,
        reason: "deny_project_visibility",
      });
      await expect(decide("agent:read", agentResource(fixture.unboundAgent.id))).resolves.toMatchObject({
        allowed: true,
      });
      await expect(decide("agent:read", agentResource(fixture.salesAgent.id))).resolves.toMatchObject({
        allowed: true,
      });
    });

    it("denies issue:mutate and issue:comment on a Delivery issue and allows unbound and Sales issues", async () => {
      for (const action of ["issue:mutate", "issue:comment"] as const) {
        await expect(decide(action, issueResource(fixture.deliveryIssue))).resolves.toMatchObject({
          allowed: false,
          reason: "deny_project_visibility",
        });
        await expect(decide(action, issueResource(fixture.unboundIssue))).resolves.toMatchObject({
          allowed: true,
          reason: "allow_simple_company_member",
        });
        await expect(decide(action, issueResource(fixture.salesIssue))).resolves.toMatchObject({
          allowed: true,
          reason: "allow_simple_company_member",
        });
      }
    });

    it("keeps a restricted viewer's issue:mutate deny as deny_missing_grant", async () => {
      const salesViewerId = await createMember(db, fixture.company.id, "viewer");
      await grantProjectsAccess(db, fixture.company.id, salesViewerId, { categoryIds: [fixture.salesProject.categoryId] });
      await expect(authorizationService(db).decide({
        actor: sessionActor(salesViewerId),
        action: "issue:mutate",
        resource: issueResource(fixture.deliveryIssue),
      })).resolves.toMatchObject({ allowed: false, reason: "deny_missing_grant" });
    });

    it("keeps company_scope:read allowed", async () => {
      await expect(decide("company_scope:read", { type: "company", companyId: fixture.company.id }))
        .resolves.toMatchObject({ allowed: true, reason: "allow_simple_company_member" });
    });

    it("does not reuse one company's visibility for another company on the same actor object", async () => {
      const otherCompany = await createCompany(db);
      await createMember(db, otherCompany.id, "operator", fixture.salesOperatorId);
      await grantProjectsAccess(db, otherCompany.id, fixture.salesOperatorId, null);
      const otherProject = await createProject(db, otherCompany.id, null);
      const otherIssue = await createIssue(db, otherCompany.id, otherProject.id);

      const actor = sessionActor(fixture.salesOperatorId);
      const authz = authorizationService(db);
      await expect(authz.decide({ actor, action: "issue:read", resource: issueResource(fixture.deliveryIssue) }))
        .resolves.toMatchObject({ allowed: false });
      await expect(authz.decide({ actor, action: "issue:read", resource: issueResource(otherIssue) }))
        .resolves.toMatchObject({ allowed: true });
    });
  });

  describe("cloud_tenant membership shortcut", () => {
    function cloudActor(userId: string): AuthorizationActor {
      return { type: "board", userId, source: "cloud_tenant", isInstanceAdmin: false };
    }

    async function decide(userId: string, action: AuthorizationAction, resource: AuthorizationResource) {
      return authorizationService(db).decide({ actor: cloudActor(userId), action, resource });
    }

    it("denies a restricted member's reads and writes on a Delivery issue under enforce", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      for (const action of ["issue:read", "issue:mutate", "issue:comment"] as const) {
        await expect(decide(fixture.salesOperatorId, action, issueResource(fixture.deliveryIssue)))
          .resolves.toMatchObject({ allowed: false, reason: "deny_project_visibility" });
        await expect(decide(fixture.salesOperatorId, action, issueResource(fixture.salesIssue)))
          .resolves.toMatchObject({ allowed: true, reason: "allow_company_member" });
      }
      await expect(decide(fixture.salesOperatorId, "project:read", {
        type: "project",
        companyId: fixture.company.id,
        projectId: fixture.deliveryProject.id,
      })).resolves.toMatchObject({ allowed: false, reason: "deny_project_visibility" });
    });

    it("leaves owner and org-grant members unchanged under enforce", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      for (const userId of [fixture.ownerId, fixture.orgOperatorId]) {
        for (const action of ["issue:read", "issue:mutate", "issue:comment"] as const) {
          await expect(decide(userId, action, issueResource(fixture.deliveryIssue)))
            .resolves.toMatchObject({ allowed: true, reason: "allow_company_member" });
        }
      }
    });

    for (const mode of ["off", "shadow"] as const) {
      it(`allows a restricted member unchanged (mode=${mode})`, async () => {
        vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
        for (const action of ["issue:read", "issue:mutate", "issue:comment"] as const) {
          await expect(decide(fixture.salesOperatorId, action, issueResource(fixture.deliveryIssue)))
            .resolves.toMatchObject({ allowed: true, reason: "allow_company_member" });
        }
      });
    }
  });

  // WIR-1187 (T5c): an agent acting for a Sales-only user must not write to a
  // Delivery issue, even when the route's issue resource omits the projectId.
  describe("agent writes on behalf of a restricted responsible user", () => {
    function agentActor(agentId: string, onBehalfOfUserId: string): AuthorizationActor {
      return {
        type: "agent",
        agentId,
        companyId: fixture.company.id,
        source: "agent_jwt",
        onBehalfOfUserId,
      };
    }

    async function decideFor(
      userId: string,
      action: AuthorizationAction,
      resource: AuthorizationResource,
      scope?: Record<string, unknown>,
    ) {
      return authorizationService(db).decide({
        actor: agentActor(fixture.unboundAgent.id, userId),
        action,
        resource,
        scope,
      });
    }

    const companyIssue = () => ({ type: "issue" as const, companyId: fixture.company.id });

    beforeEach(async () => {
      // The intersection only evaluates responsible users that exist.
      for (const id of [fixture.salesOperatorId, fixture.ownerId]) {
        await db.insert(authUsers).values({
          id,
          name: `User ${id}`,
          email: `${id}@example.com`,
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    });

    it("denies issue writes to a Delivery issue under enforce, whatever the resource carries", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      for (const action of ["issue:mutate", "issue:comment"] as const) {
        for (const [resource, scope] of [
          [issueResource(fixture.deliveryIssue), undefined],
          [{ ...companyIssue(), issueId: fixture.deliveryIssue.id }, undefined],
          [companyIssue(), { issueId: fixture.deliveryIssue.id }],
          [companyIssue(), { projectId: fixture.deliveryProject.id }],
          [{ ...companyIssue(), parentIssueId: fixture.deliveryIssue.id }, undefined],
          // An explicit null projectId is not trusted over the stored row.
          [{ ...companyIssue(), issueId: fixture.deliveryIssue.id, projectId: null }, undefined],
          [companyIssue(), { issueId: fixture.deliveryIssue.id, projectId: null }],
          [{ ...companyIssue(), projectId: null, parentIssueId: fixture.deliveryIssue.id }, undefined],
        ] as Array<[AuthorizationResource, Record<string, unknown> | undefined]>) {
          await expect(decideFor(fixture.salesOperatorId, action, resource, scope)).resolves.toMatchObject({
            allowed: false,
            reason: "deny_project_visibility",
            code: "RESPONSIBLE_USER_UNAUTHORIZED",
          });
        }
      }
    });

    it("allows Sales and unbound issues, and every issue for an owner, under enforce", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      for (const issue of [fixture.salesIssue, fixture.unboundIssue]) {
        await expect(decideFor(fixture.salesOperatorId, "issue:mutate", { ...companyIssue(), issueId: issue.id }))
          .resolves.toMatchObject({ allowed: true });
      }
      await expect(decideFor(fixture.ownerId, "issue:mutate", { ...companyIssue(), issueId: fixture.deliveryIssue.id }))
        .resolves.toMatchObject({ allowed: true });
    });

    for (const mode of ["off", "shadow"] as const) {
      it(`keeps the agent's allow in ${mode} mode`, async () => {
        vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
        await expect(decideFor(fixture.salesOperatorId, "issue:mutate", { ...companyIssue(), issueId: fixture.deliveryIssue.id }))
          .resolves.toMatchObject({ allowed: true });
      });
    }
  });

  describe("shadow and off modes", () => {
    it("shadow allows the would-be deny and logs it", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "shadow");
      const info = vi.spyOn(logger, "info");
      const decision = await authorizationService(db).decide({
        actor: sessionActor(fixture.salesOperatorId),
        action: "issue:read",
        resource: issueResource(fixture.deliveryIssue),
      });
      expect(decision).toMatchObject({ allowed: true, reason: "allow_simple_company_member" });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: "project_visibility_shadow_deny", action: "issue:read", resourceType: "issue" }),
        expect.any(String),
      );
    });

    it("shadow allows a would-be issue:mutate / issue:comment deny and logs it", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "shadow");
      const info = vi.spyOn(logger, "info");
      for (const action of ["issue:mutate", "issue:comment"] as const) {
        const decision = await authorizationService(db).decide({
          actor: sessionActor(fixture.salesOperatorId),
          action,
          resource: issueResource(fixture.deliveryIssue),
        });
        expect(decision).toMatchObject({ allowed: true, reason: "allow_simple_company_member" });
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ event: "project_visibility_shadow_deny", action, resourceType: "issue" }),
          expect.any(String),
        );
      }
    });

    it("shadow keeps the allow when the visibility lookup throws", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "shadow");
      const warn = vi.spyOn(logger, "warn");
      const failingDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "select") {
            return (...args: unknown[]) => {
              // Fail only resolveProjectVisibility's projects:access grant lookup.
              const fields = args[0];
              if (fields && typeof fields === "object" && Object.keys(fields).join() === "scope") {
                throw new Error("visibility lookup failed");
              }
              return (target.select as (...a: unknown[]) => unknown)(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const decision = await authorizationService(failingDb).decide({
        actor: sessionActor(fixture.salesOperatorId),
        action: "issue:read",
        resource: issueResource(fixture.deliveryIssue),
      });
      expect(decision).toMatchObject({ allowed: true, reason: "allow_simple_company_member" });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: "project_visibility_shadow_error" }),
        expect.any(String),
      );
    });

    it("off issues no queries beyond the baseline decision", async () => {
      const selects = vi.spyOn(db, "select");
      async function countSelects(mode: "off" | "enforce", userId: string) {
        vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
        // Membership and grant reads are cached across requests; start every
        // count cold so the comparison is between decision paths, not caches.
        clearMembershipReadCacheForDb(db);
        selects.mockClear();
        await authorizationService(db).decide({
          actor: sessionActor(userId),
          action: "issue:read",
          resource: issueResource(fixture.deliveryIssue),
        });
        return selects.mock.calls.length;
      }
      // An owner's decision never reaches the visibility hook's queries in off
      // mode, so it is the baseline query count for this decision path.
      const baseline = await countSelects("off", fixture.ownerId);
      expect(await countSelects("off", fixture.salesOperatorId)).toBe(baseline);
      // Sanity check that the counter would see the hook's queries.
      expect(await countSelects("enforce", fixture.salesOperatorId)).toBeGreaterThan(baseline);
    });

    it("off allows without logging", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const info = vi.spyOn(logger, "info");
      const decision = await authorizationService(db).decide({
        actor: sessionActor(fixture.salesOperatorId),
        action: "issue:read",
        resource: issueResource(fixture.deliveryIssue),
      });
      expect(decision).toMatchObject({ allowed: true, reason: "allow_simple_company_member" });
      expect(info).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "project_visibility_shadow_deny" }),
        expect.any(String),
      );
    });
  });

  /**
   * Regression table: every decision for unrestricted actors must match the
   * pre-change snapshot below in every mode. The expected values were recorded
   * against authorization.ts before the project-visibility hook was added.
   */
  describe("unrestricted actors are unchanged in every mode", () => {
    type Row = [string, AuthorizationAction, string, boolean, string];
    const actors = [
      "owner",
      "admin",
      "orgOperator",
      "orgViewer",
      "nonMember",
      "localImplicit",
      "salesOperatorBaseline",
    ] as const;

    function actorFor(name: (typeof actors)[number]): AuthorizationActor {
      if (name === "localImplicit") return { type: "board", userId: "local-board", source: "local_implicit" };
      if (name === "owner") return sessionActor(fixture.ownerId);
      if (name === "admin") return sessionActor(fixture.adminId);
      if (name === "orgOperator") return sessionActor(fixture.orgOperatorId);
      if (name === "orgViewer") return sessionActor(fixture.orgViewerId);
      if (name === "nonMember") return sessionActor(`user-${randomUUID()}`);
      return sessionActor(fixture.salesOperatorId);
    }

    function resourceFor(name: string): AuthorizationResource {
      const companyId = fixture.company.id;
      switch (name) {
        case "deliveryIssue": return issueResource(fixture.deliveryIssue);
        case "salesIssue": return issueResource(fixture.salesIssue);
        case "unboundIssue": return issueResource(fixture.unboundIssue);
        case "deliveryProject": return { type: "project", companyId, projectId: fixture.deliveryProject.id };
        case "salesProject": return { type: "project", companyId, projectId: fixture.salesProject.id };
        case "deliveryAgent": return { type: "agent", companyId, agentId: fixture.deliveryAgent.id };
        case "unboundAgent": return { type: "agent", companyId, agentId: fixture.unboundAgent.id };
        case "company": return { type: "company", companyId };
        default: throw new Error(`unknown resource ${name}`);
      }
    }

    const cases: Array<[AuthorizationAction, string]> = [
      ["issue:read", "deliveryIssue"],
      ["issue:read", "salesIssue"],
      ["issue:read", "unboundIssue"],
      ["issue:mutate", "deliveryIssue"],
      ["issue:comment", "deliveryIssue"],
      ["project:read", "deliveryProject"],
      ["project:read", "salesProject"],
      ["agent:read", "deliveryAgent"],
      ["agent:read", "unboundAgent"],
      ["company_scope:read", "company"],
    ];

    const snapshot: Record<(typeof actors)[number], Row[]> = {
      owner: cases.map(([action, resource]) => ["owner", action, resource, true, "allow_simple_company_member"]),
      admin: cases.map(([action, resource]) => ["admin", action, resource, true, "allow_simple_company_member"]),
      orgOperator: cases.map(([action, resource]) => ["orgOperator", action, resource, true, "allow_simple_company_member"]),
      orgViewer: cases.map(([action, resource]): Row => [
        "orgViewer",
        action,
        resource,
        action !== "issue:mutate" && action !== "issue:comment",
        action === "issue:mutate" || action === "issue:comment" ? "deny_missing_grant" : "allow_simple_company_member",
      ]),
      nonMember: cases.map(([action, resource]) => ["nonMember", action, resource, false, "deny_missing_membership"]),
      localImplicit: cases.map(([action, resource]) => ["localImplicit", action, resource, true, "allow_local_board"]),
      // The sales-only operator only differs from baseline under enforce; off
      // and shadow must reproduce the pre-change decision exactly.
      salesOperatorBaseline: cases.map(([action, resource]) => ["salesOperatorBaseline", action, resource, true, "allow_simple_company_member"]),
    };

    async function record(name: (typeof actors)[number]) {
      const authz = authorizationService(db);
      const actor = actorFor(name);
      const rows: Row[] = [];
      for (const [action, resource] of cases) {
        const decision = await authz.decide({ actor, action, resource: resourceFor(resource) });
        rows.push([name, action, resource, decision.allowed, decision.reason]);
      }
      return rows;
    }

    for (const mode of ["off", "shadow", "enforce"] as const) {
      it(`matches the pre-change snapshot for owner, admin, org-grant operator/viewer, non-member and local_implicit (mode=${mode})`, async () => {
        vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
        for (const name of ["owner", "admin", "orgOperator", "orgViewer", "nonMember", "localImplicit"] as const) {
          expect(await record(name)).toEqual(snapshot[name]);
        }
      });
    }

    for (const mode of ["off", "shadow"] as const) {
      it(`matches the pre-change snapshot for a restricted operator (mode=${mode})`, async () => {
        vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
        expect(await record("salesOperatorBaseline")).toEqual(snapshot.salesOperatorBaseline);
      });
    }
  });
});
