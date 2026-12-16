import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  companySkills,
  createDb,
  principalPermissionGrants,
  projectBindings,
  projectCategories,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { companySkillRoutes } from "../routes/company-skills.js";
import { skillAccessRequestContext } from "../services/skill-access.js";

/**
 * WIR-134 (T16): under `enforce` a Delivery-bound skill is hidden from a Sales-only
 * operator (omitted from the list, 404 on detail) and cannot be newly assigned to an
 * agent that is not in Delivery. Unbound skills behave exactly as before.
 */

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const DELIVERY_KEY = "local/delivery-only";
const SALES_KEY = "local/sales-only";
const UNBOUND_KEY = "local/unbound";

describeEmbeddedPostgres("skill project bindings", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-skill-bindings-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function actorFor(companyId: string, userId: string, membershipRole: string): Express.Request["actor"] {
    return {
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole }],
    } as Express.Request["actor"];
  }

  function app(actor: Express.Request["actor"]) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    instance.use(skillAccessRequestContext);
    instance.use("/api", agentRoutes(db));
    instance.use("/api", companySkillRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function insertAgent(companyId: string, name: string) {
    const [row] = await db.insert(agents).values({
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    return row!;
  }

  async function insertSkill(companyId: string, key: string) {
    const slug = key.split("/").pop()!;
    const [row] = await db.insert(companySkills).values({
      companyId,
      key,
      slug,
      name: slug,
      markdown: `---\nname: ${slug}\ndescription: ${slug}\n---\n\n# ${slug}\n`,
      sourceType: "github",
      sourceLocator: "https://github.com/fixture/skills",
    }).returning();
    return row!;
  }

  async function seed() {
    const [company] = await db.insert(companies).values({
      name: `Skill bindings ${randomUUID()}`,
      issuePrefix: `S${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    }).returning();
    const companyId = company!.id;
    const [sales] = await db.insert(projectCategories).values({ companyId, name: "Sales" }).returning();
    const [delivery] = await db.insert(projectCategories).values({ companyId, name: "Delivery" }).returning();

    const salesAgent = await insertAgent(companyId, "SalesAgent");
    const deliveryAgent = await insertAgent(companyId, "DeliveryAgent");
    const deliveryLead = await insertAgent(companyId, "DeliveryLead");
    const noProjectAgent = await insertAgent(companyId, "NoProjectAgent");
    const unboundAgent = await insertAgent(companyId, "UnboundAgent");

    const [salesProject] = await db.insert(projects).values({
      companyId,
      name: "Sales project",
      categoryId: sales!.id,
    }).returning();
    const [deliveryProject] = await db.insert(projects).values({
      companyId,
      name: "Delivery project",
      categoryId: delivery!.id,
      leadAgentId: deliveryLead.id,
    }).returning();

    const deliverySkill = await insertSkill(companyId, DELIVERY_KEY);
    const salesSkill = await insertSkill(companyId, SALES_KEY);
    const unboundSkill = await insertSkill(companyId, UNBOUND_KEY);

    const bind = (targetType: "agent" | "skill", targetId: string, projectId: string) => ({
      companyId,
      projectId,
      targetType,
      targetId,
      createdByUserId: "tester",
    });
    await db.insert(projectBindings).values([
      bind("agent", salesAgent.id, salesProject!.id),
      bind("agent", deliveryAgent.id, deliveryProject!.id),
      bind("skill", deliverySkill.id, deliveryProject!.id),
      bind("skill", salesSkill.id, salesProject!.id),
    ]);

    const ownerId = `user-${randomUUID()}`;
    const salesOperatorId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: salesOperatorId, status: "active", membershipRole: "operator" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "agents:configure",
      scope: null,
      grantedByUserId: null,
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "agents:create",
      scope: null,
      grantedByUserId: null,
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: salesOperatorId,
      permissionKey: "projects:access",
      scope: { categoryIds: [sales!.id] },
      grantedByUserId: null,
    });

    return {
      companyId,
      owner: actorFor(companyId, ownerId, "owner"),
      salesOperator: actorFor(companyId, salesOperatorId, "operator"),
      salesAgent,
      deliveryAgent,
      deliveryLead,
      noProjectAgent,
      unboundAgent,
      deliverySkill,
      salesSkill,
      unboundSkill,
    };
  }

  async function listKeys(actor: Express.Request["actor"], companyId: string) {
    const res = await request(app(actor)).get(`/api/companies/${companyId}/skills`);
    expect(res.status).toBe(200);
    return (res.body as Array<{ key: string }>).map((skill) => skill.key);
  }

  async function sync(actor: Express.Request["actor"], agentId: string, key: string, mode = "add") {
    return request(app(actor)).post(`/api/agents/${agentId}/skills/sync`).send({ mode, desiredSkills: [key] });
  }

  async function desiredSkillsOf(agentId: string) {
    const [row] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, agentId));
    const pref = (row!.adapterConfig as Record<string, any>).paperclipSkillSync;
    return (pref?.desiredSkills ?? []) as string[];
  }

  describe("operator visibility", () => {
    it("hides a Delivery-bound skill from a Sales-only operator under enforce", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();

      const keys = await listKeys(s.salesOperator, s.companyId);
      expect(keys).toContain(SALES_KEY);
      expect(keys).toContain(UNBOUND_KEY);
      expect(keys).not.toContain(DELIVERY_KEY);

      const hidden = await request(app(s.salesOperator)).get(`/api/companies/${s.companyId}/skills/${s.deliverySkill.id}`);
      const missing = await request(app(s.salesOperator)).get(`/api/companies/${s.companyId}/skills/${randomUUID()}`);
      expect(hidden.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(hidden.body).toEqual(missing.body);

      const visible = await request(app(s.salesOperator)).get(`/api/companies/${s.companyId}/skills/${s.salesSkill.id}`);
      expect(visible.status).toBe(200);
      const unbound = await request(app(s.salesOperator)).get(`/api/companies/${s.companyId}/skills/${s.unboundSkill.id}`);
      expect(unbound.status).toBe(200);
    });

    it("shows every skill to the owner", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      const keys = await listKeys(s.owner, s.companyId);
      expect(keys).toEqual(expect.arrayContaining([DELIVERY_KEY, SALES_KEY, UNBOUND_KEY]));
      const detail = await request(app(s.owner)).get(`/api/companies/${s.companyId}/skills/${s.deliverySkill.id}`);
      expect(detail.status).toBe(200);
    });

    it.each(["off", "shadow"])("leaves the list and detail unchanged in %s mode", async (mode) => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
      const s = await seed();
      const keys = await listKeys(s.salesOperator, s.companyId);
      expect(keys).toEqual(expect.arrayContaining([DELIVERY_KEY, SALES_KEY, UNBOUND_KEY]));
      const detail = await request(app(s.salesOperator)).get(`/api/companies/${s.companyId}/skills/${s.deliverySkill.id}`);
      expect(detail.status).toBe(200);
    });
  });

  describe("assignment", () => {
    it("rejects assigning a Delivery-bound skill to a Sales-bound agent", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      const res = await sync(s.owner, s.salesAgent.id, DELIVERY_KEY);
      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ code: "skill_project_binding_denied", skills: [DELIVERY_KEY] });
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([]);
    });

    it("rejects the same assignment through PATCH adapterConfig", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      const res = await request(app(s.owner))
        .patch(`/api/agents/${s.salesAgent.id}`)
        .send({ adapterConfig: { paperclipSkillSync: { desiredSkills: [DELIVERY_KEY] } } });
      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ code: "skill_project_binding_denied" });
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([]);
    });

    it("rejects a case-variant key, a slug, and an id for a bound skill", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      for (const ref of ["LOCAL/DELIVERY-ONLY", "delivery-only", s.deliverySkill.id]) {
        const patched = await request(app(s.owner))
          .patch(`/api/agents/${s.salesAgent.id}`)
          .send({ adapterConfig: { paperclipSkillSync: { desiredSkills: [ref] } } });
        expect(patched.status).toBe(422);
        const synced = await sync(s.owner, s.salesAgent.id, ref);
        expect(synced.status).toBe(422);
      }
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([]);
    });

    it("rejects a config rollback that would restore a skill the agent may not use", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const s = await seed();
      expect((await sync(s.owner, s.salesAgent.id, DELIVERY_KEY)).status).toBe(200);
      expect((await sync(s.owner, s.salesAgent.id, DELIVERY_KEY, "remove")).status).toBe(200);
      const revisions = await request(app(s.owner)).get(`/api/agents/${s.salesAgent.id}/config-revisions`);
      expect(revisions.status).toBe(200);
      const withSkill = (revisions.body as Array<{ id: string; afterConfig: any }>).find((revision) =>
        revision.afterConfig?.adapterConfig?.paperclipSkillSync?.desiredSkills?.includes(DELIVERY_KEY));
      expect(withSkill).toBeDefined();

      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const res = await request(app(s.owner))
        .post(`/api/agents/${s.salesAgent.id}/config-revisions/${withSkill!.id}/rollback`)
        .send({});
      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ code: "skill_project_binding_denied" });
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([]);
    });

    it("rejects creating an agent with no project and a bound skill", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      const res = await request(app(s.owner))
        .post(`/api/companies/${s.companyId}/agents`)
        .send({ name: "Fresh", role: "engineer", adapterType: "codex_local", adapterConfig: {}, desiredSkills: [DELIVERY_KEY] });
      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ code: "skill_project_binding_denied" });
    });

    it("allows a Delivery-bound agent and a Delivery-leading agent", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      const bound = await sync(s.owner, s.deliveryAgent.id, DELIVERY_KEY);
      expect(bound.status).toBe(200);
      expect(await desiredSkillsOf(s.deliveryAgent.id)).toEqual([DELIVERY_KEY]);
      const lead = await sync(s.owner, s.deliveryLead.id, DELIVERY_KEY);
      expect(lead.status).toBe(200);
    });

    it("assigns unbound skills to any agent as before", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const s = await seed();
      for (const agent of [s.salesAgent, s.deliveryAgent, s.noProjectAgent, s.unboundAgent]) {
        const res = await sync(s.owner, agent.id, UNBOUND_KEY);
        expect(res.status).toBe(200);
        expect(await desiredSkillsOf(agent.id)).toEqual([UNBOUND_KEY]);
      }
    });

    it("does not re-check a skill the agent already carries", async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const s = await seed();
      expect((await sync(s.owner, s.salesAgent.id, DELIVERY_KEY)).status).toBe(200);
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
      const again = await sync(s.owner, s.salesAgent.id, DELIVERY_KEY, "replace");
      expect(again.status).toBe(200);
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([DELIVERY_KEY]);
    });

    it.each(["off", "shadow"])("allows the assignment in %s mode", async (mode) => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
      const s = await seed();
      const res = await sync(s.owner, s.salesAgent.id, DELIVERY_KEY);
      expect(res.status).toBe(200);
      expect(await desiredSkillsOf(s.salesAgent.id)).toEqual([DELIVERY_KEY]);
    });
  });
});
