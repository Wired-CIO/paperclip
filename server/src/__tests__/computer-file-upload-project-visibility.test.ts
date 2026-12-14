import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { agents, companyMemberships, principalPermissionGrants, projectBindings, projectCategories, projects } from "@paperclipai/db";
import { computerFileUploadRoutes } from "../routes/computer-file-uploads.js";
import type { ComputerFileUploadService } from "../services/computer-file-upload.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

// Upload sessions target an agent's computer. An agent bound to a project the
// caller cannot see answers exactly like a missing agent, as /agents/:id does.
describeEmbeddedPostgres("computer file uploads: project-hidden agents", () => {
  const ctx = useEmbeddedPostgres("computer-upload-visibility-");

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const createSession = vi.fn(async () => ({ transferId: randomUUID(), uploadTarget: "local_stream" }));
  const uploadService = { createSession } as unknown as ComputerFileUploadService;
  const payload = Buffer.from("SQLite format 3\0visibility", "utf8");
  const body = {
    remotePath: "~/data/archive.sqlite",
    sizeBytes: payload.length,
    sha256: createHash("sha256").update(payload).digest("hex"),
    contentEncoding: "identity",
    overwrite: false,
  };

  it("answers 404 for an agent bound to a hidden project and 201 for a visible one", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const owner = await seedCompanyWithBoardAccess(ctx.db, "Upload visibility");
    const companyId = owner.companyId;
    const [sales] = await ctx.db.insert(projectCategories).values({ companyId, name: "Sales" }).returning();
    const [delivery] = await ctx.db.insert(projectCategories).values({ companyId, name: "Delivery" }).returning();
    const [salesProject] = await ctx.db.insert(projects).values({ companyId, name: "Sales project", categoryId: sales!.id }).returning();
    const [deliveryProject] = await ctx.db.insert(projects).values({ companyId, name: "Delivery project", categoryId: delivery!.id }).returning();
    const [visibleAgent, hiddenAgent] = await ctx.db.insert(agents).values([
      { companyId, name: "Sales agent", adapterType: "process", status: "active" },
      { companyId, name: "Delivery agent", adapterType: "process", status: "active" },
    ]).returning();
    await ctx.db.insert(projectBindings).values([
      { companyId, projectId: salesProject!.id, targetType: "agent", targetId: visibleAgent!.id, createdByUserId: owner.userId },
      { companyId, projectId: deliveryProject!.id, targetType: "agent", targetId: hiddenAgent!.id, createdByUserId: owner.userId },
    ]);
    const operatorId = `user-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: operatorId, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ctx.db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: operatorId,
      permissionKey: "projects:access", scope: { categoryIds: [sales!.id] }, grantedByUserId: null,
    });
    const operator: BoardActor = {
      type: "board", source: "session", userId: operatorId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    };
    const factory = (db: typeof ctx.db) => computerFileUploadRoutes(db, uploadService);
    const operatorApp = routeApp(ctx.db, operator, factory);
    const ownerApp = routeApp(ctx.db, owner.actor, factory);
    const sessionPath = (agentId: string) => `/api/agents/${agentId}/computer/files/upload-sessions`;

    const hidden = await request(operatorApp).post(sessionPath(hiddenAgent!.id)).send(body).expect(404);
    expect(hidden.body).toEqual({ error: "Agent not found" });
    await request(operatorApp).post(`${sessionPath(hiddenAgent!.id)}/${randomUUID()}/commit`).send({}).expect(404);
    expect(createSession).not.toHaveBeenCalled();

    await request(operatorApp).post(sessionPath(visibleAgent!.id)).send(body).expect(201);
    await request(ownerApp).post(sessionPath(hiddenAgent!.id)).send(body).expect(201);
    expect(createSession).toHaveBeenCalledTimes(2);

    // Without enforcement the hidden agent is reachable, exactly as upstream ships it.
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
    await request(operatorApp).post(sessionPath(hiddenAgent!.id)).send(body).expect(201);
  });
});
