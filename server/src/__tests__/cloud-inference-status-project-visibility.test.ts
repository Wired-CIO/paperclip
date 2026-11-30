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
  projectBindings,
  projectCategories,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { cloudInferenceRoutes } from "../routes/cloud-inference.js";

/**
 * Upstream's cloud-inference status names every trial-inference agent and the task behind an
 * exhausted run. Under `enforce` a Sales-only operator must not see Delivery-bound agents or the
 * Delivery task id; the owner sees everything, and `off` / `shadow` narrow nothing.
 */

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cloud-inference status honours project visibility", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cloud-inference-visibility-");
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
    instance.use("/api", cloudInferenceRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function seed() {
    const prefix = `C${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({
      name: `Cloud inference visibility ${randomUUID()}`,
      issuePrefix: prefix,
    }).returning();
    const companyId = company!.id;
    const [sales] = await db.insert(projectCategories).values({ companyId, name: "Sales" }).returning();
    const [delivery] = await db.insert(projectCategories).values({ companyId, name: "Delivery" }).returning();
    const [salesProject] = await db.insert(projects).values({ companyId, name: "Sales project", categoryId: sales!.id }).returning();
    const [deliveryProject] = await db.insert(projects).values({ companyId, name: "Delivery project", categoryId: delivery!.id }).returning();
    const agentValues = (name: string) => ({
      companyId, name, role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { cloudTrialInference: true }, permissions: {},
    });
    const [salesAgent, deliveryAgent] = await db.insert(agents).values([
      agentValues("Sales trial agent"),
      agentValues("Delivery trial agent"),
    ]).returning();
    await db.insert(projectBindings).values([
      { companyId, projectId: salesProject!.id, targetType: "agent", targetId: salesAgent!.id, createdByUserId: "seed" },
      { companyId, projectId: deliveryProject!.id, targetType: "agent", targetId: deliveryAgent!.id, createdByUserId: "seed" },
    ]);
    const [deliveryIssue] = await db.insert(issues).values({
      companyId, identifier: `${prefix}-1`, title: "Delivery task", status: "in_progress" as const,
      priority: "medium" as const, projectId: deliveryProject!.id,
    }).returning();
    await db.insert(heartbeatRuns).values({
      companyId, agentId: deliveryAgent!.id, status: "failed" as const, issueId: deliveryIssue!.id,
      errorCode: "cloud_trial_exhausted", contextSnapshot: { issueId: deliveryIssue!.id },
    });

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
      salesAgent: salesAgent!,
      deliveryAgent: deliveryAgent!,
      deliveryIssue: deliveryIssue!,
    };
  }

  const statusUrl = (companyId: string) => `/api/companies/${companyId}/cloud-inference/status`;

  it("enforce: a Sales-only operator sees neither the Delivery agent nor its blocked run's task", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const fixture = await seed();

    const res = await request(app(fixture.salesOperator)).get(statusUrl(fixture.companyId));
    expect(res.status, res.text).toBe(200);
    expect(res.body.trialAgentIds).toEqual([fixture.salesAgent.id]);
    expect(res.body.trialAgents.map((a: { id: string }) => a.id)).toEqual([fixture.salesAgent.id]);
    expect(res.body.blockedRun).toBeNull();
    expect(res.text).not.toContain(fixture.deliveryAgent.id);
    expect(res.text).not.toContain(fixture.deliveryIssue.id);
    expect(res.text).not.toContain("Delivery trial agent");
  });

  it("enforce: the owner still sees every trial agent and the blocked run", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const fixture = await seed();

    const res = await request(app(fixture.owner)).get(statusUrl(fixture.companyId));
    expect(res.status, res.text).toBe(200);
    expect([...res.body.trialAgentIds].sort()).toEqual([fixture.salesAgent.id, fixture.deliveryAgent.id].sort());
    expect(res.body.blockedRun).toMatchObject({ agentId: fixture.deliveryAgent.id, issueId: fixture.deliveryIssue.id });
  });

  for (const mode of ["off", "shadow"]) {
    it(`${mode} mode narrows nothing for a Sales-only operator`, async () => {
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", mode);
      const fixture = await seed();

      const res = await request(app(fixture.salesOperator)).get(statusUrl(fixture.companyId));
      expect(res.status, res.text).toBe(200);
      expect([...res.body.trialAgentIds].sort()).toEqual([fixture.salesAgent.id, fixture.deliveryAgent.id].sort());
      expect(res.body.blockedRun).toMatchObject({ issueId: fixture.deliveryIssue.id });
    });
  }
});
