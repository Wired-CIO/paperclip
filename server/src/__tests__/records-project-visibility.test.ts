import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { agents, companyMemberships, issues, principalPermissionGrants, projectBindings, projectCategories, projects } from "@paperclipai/db";
import { recordRoutes } from "../routes/records.js";
import { recordsService } from "../services/records.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

// Records are company-wide, but the tasks linked to a record are not: a
// board user whose projects:access grant narrows what they can see must not
// learn a hidden project's task identifiers or titles through a record.
describeEmbeddedPostgres("records: linked tasks follow project visibility", () => {
  const ctx = useEmbeddedPostgres("records-project-visibility-");

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function seed() {
    const owner = await seedCompanyWithBoardAccess(ctx.db, "Records visibility");
    const [sales] = await ctx.db.insert(projectCategories).values({ companyId: owner.companyId, name: "Sales" }).returning();
    const [delivery] = await ctx.db.insert(projectCategories).values({ companyId: owner.companyId, name: "Delivery" }).returning();
    const [salesProject] = await ctx.db.insert(projects).values({ companyId: owner.companyId, name: "Sales project", categoryId: sales!.id }).returning();
    const [deliveryProject] = await ctx.db.insert(projects).values({ companyId: owner.companyId, name: "Delivery project", categoryId: delivery!.id }).returning();
    const [visibleTask] = await ctx.db.insert(issues).values({
      companyId: owner.companyId, title: "Visible sales task", status: "todo", createdByUserId: owner.userId, projectId: salesProject!.id,
    }).returning();
    const [hiddenTask] = await ctx.db.insert(issues).values({
      companyId: owner.companyId, title: "Hidden delivery task", status: "todo", createdByUserId: owner.userId, projectId: deliveryProject!.id,
    }).returning();
    const [agent] = await ctx.db.insert(agents).values({
      companyId: owner.companyId, name: "Delivery agent", adapterType: "process", status: "active",
    }).returning();
    await ctx.db.insert(projectBindings).values({
      companyId: owner.companyId, projectId: deliveryProject!.id, targetType: "agent", targetId: agent!.id, createdByUserId: owner.userId,
    });

    const operatorId = `user-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId: owner.companyId, principalType: "user", principalId: operatorId, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ctx.db.insert(principalPermissionGrants).values({
      companyId: owner.companyId, principalType: "user", principalId: operatorId,
      permissionKey: "projects:access", scope: { categoryIds: [sales!.id] }, grantedByUserId: null,
    });
    const operator: BoardActor = {
      type: "board", source: "session", userId: operatorId, companyIds: [owner.companyId],
      memberships: [{ companyId: owner.companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    };
    return { owner, operator, visibleTask: visibleTask!, hiddenTask: hiddenTask!, agent: agent! };
  }

  it("lists and counts only the linked tasks inside the caller's visible projects", async () => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
    const f = await seed();
    const companyId = f.owner.companyId;
    const service = recordsService(ctx.db);
    const database = await service.createDatabase(companyId, { path: "crm/accounts", name: "Accounts" });
    const record = await service.createRecord(companyId, database.id, { title: "Acme", properties: {} });
    await service.linkRecordIssue(companyId, record.id, { issueId: f.visibleTask.id, relationship: "work" });
    await service.linkRecordIssue(companyId, record.id, { issueId: f.hiddenTask.id, relationship: "work" });

    const ownerApp = routeApp(ctx.db, f.owner.actor, (db) => recordRoutes(db));
    const operatorApp = routeApp(ctx.db, f.operator, (db) => recordRoutes(db));
    const linkedIds = (body: { linkedIssues: Array<{ issueId: string }> }) => body.linkedIssues.map((row) => row.issueId).sort();

    const ownerDetail = await request(ownerApp).get(`/api/companies/${companyId}/records/${record.id}`).expect(200);
    expect(linkedIds(ownerDetail.body)).toEqual([f.visibleTask.id, f.hiddenTask.id].sort());

    const operatorDetail = await request(operatorApp).get(`/api/companies/${companyId}/records/${record.id}`).expect(200);
    expect(linkedIds(operatorDetail.body)).toEqual([f.visibleTask.id]);
    expect(JSON.stringify(operatorDetail.body)).not.toContain("Hidden delivery task");

    const ownerList = await request(ownerApp).get(`/api/companies/${companyId}/record-databases/${database.id}/records`).expect(200);
    const operatorList = await request(operatorApp).get(`/api/companies/${companyId}/record-databases/${database.id}/records`).expect(200);
    const countOf = (body: { records: Array<{ id: string; linkedIssueCount?: number }> }) =>
      body.records.find((row) => row.id === record.id)?.linkedIssueCount;
    expect(countOf(ownerList.body)).toBe(2);
    expect(countOf(operatorList.body)).toBe(1);

    // Without enforcement the record reads exactly as upstream ships it.
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
    const unrestricted = await request(operatorApp).get(`/api/companies/${companyId}/records/${record.id}`).expect(200);
    expect(linkedIds(unrestricted.body)).toEqual([f.visibleTask.id, f.hiddenTask.id].sort());
  });
});
