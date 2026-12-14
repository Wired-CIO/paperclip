import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projectCategories,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { attentionRoutes } from "../routes/attention.js";

/**
 * WIR-1184: upstream's attention run-history names tasks (identifier, title)
 * behind failed runs. Under `enforce` a Sales-only operator gets 200 with the
 * entries of tasks in Delivery projects omitted; the owner sees every entry,
 * and `off` / `shadow` narrow nothing.
 */

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("attention run-history honours project visibility", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-attention-run-history-visibility-");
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
    instance.use("/api", attentionRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function seed() {
    const prefix = `H${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({
      name: `Run history visibility ${randomUUID()}`,
      issuePrefix: prefix,
    }).returning();
    const companyId = company!.id;
    const [sales] = await db.insert(projectCategories).values({ companyId, name: "Sales" }).returning();
    const [delivery] = await db.insert(projectCategories).values({ companyId, name: "Delivery" }).returning();
    const [salesProject] = await db.insert(projects).values({ companyId, name: "Sales project", categoryId: sales!.id }).returning();
    const [deliveryProject] = await db.insert(projects).values({ companyId, name: "Delivery project", categoryId: delivery!.id }).returning();
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    const [salesIssue, deliveryIssue, unfiledIssue] = await db.insert(issues).values([
      { companyId, identifier: `${prefix}-1`, title: "Sales task failed", status: "in_progress" as const, priority: "medium" as const, projectId: salesProject!.id },
      { companyId, identifier: `${prefix}-2`, title: "Delivery task failed", status: "in_progress" as const, priority: "medium" as const, projectId: deliveryProject!.id },
      { companyId, identifier: `${prefix}-3`, title: "Unfiled task failed", status: "in_progress" as const, priority: "medium" as const, projectId: null },
    ]).returning();
    const base = new Date("2026-04-10T10:00:00.000Z").getTime();
    await db.insert(heartbeatRuns).values([salesIssue!, deliveryIssue!, unfiledIssue!].map((issue, offset) => ({
      companyId, agentId: agent!.id, status: "failed" as const, issueId: issue.id,
      contextSnapshot: { issueId: issue.id }, createdAt: new Date(base + offset * 60_000),
    })));

    const ownerId = `user-${randomUUID()}`;
    const salesOperatorId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: salesOperatorId, status: "active", membershipRole: "operator" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: salesOperatorId,
      permissionKey: "projects:access", scope: { categoryIds: [sales!.id] }, grantedByUserId: null,
    });

    return {
      companyId,
      owner: actorFor(companyId, ownerId, "owner"),
      salesOperator: actorFor(companyId, salesOperatorId, "operator"),
      salesIssue: salesIssue!,
      deliveryIssue: deliveryIssue!,
      unfiledIssue: unfiledIssue!,
    };
  }

  const taskIdsOf = (body: Array<{ taskId: string }>) => body.map((entry) => entry.taskId).sort();

  it("enforce: 200 with hidden projects' tasks omitted for a Sales-only operator", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const fixture = await seed();

    const res = await request(app(fixture.salesOperator)).get(`/api/companies/${fixture.companyId}/attention/run-history`);
    expect(res.status, res.text).toBe(200);
    expect(taskIdsOf(res.body)).toEqual([fixture.salesIssue.id, fixture.unfiledIssue.id].sort());
    expect(res.text).not.toContain(fixture.deliveryIssue.id);
    expect(res.text).not.toContain(fixture.deliveryIssue.identifier!);
    expect(res.text).toContain(fixture.salesIssue.identifier!);
    expect(res.text).not.toContain("Delivery task failed");
  });

  it("enforce: the owner still sees every entry", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const fixture = await seed();

    const res = await request(app(fixture.owner)).get(`/api/companies/${fixture.companyId}/attention/run-history`);
    expect(res.status, res.text).toBe(200);
    expect(taskIdsOf(res.body)).toEqual([fixture.salesIssue.id, fixture.deliveryIssue.id, fixture.unfiledIssue.id].sort());
  });

  for (const mode of ["off", "shadow"]) {
    it(`${mode} mode narrows nothing for a Sales-only operator`, async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
      const fixture = await seed();

      const res = await request(app(fixture.salesOperator)).get(`/api/companies/${fixture.companyId}/attention/run-history`);
      expect(res.status, res.text).toBe(200);
      expect(taskIdsOf(res.body)).toEqual([fixture.salesIssue.id, fixture.deliveryIssue.id, fixture.unfiledIssue.id].sort());
    });
  }
});
