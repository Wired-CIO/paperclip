import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  documentMemberships,
  documentRevisions,
  documents,
  issueDocuments,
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
import { companyRoutes } from "../routes/companies.js";
import { resourceMembershipRoutes } from "../routes/resource-memberships.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Bucket = "sales" | "delivery" | "unbound";
const BUCKETS: Bucket[] = ["sales", "delivery", "unbound"];
const DOCS_PER_ISSUE = 2;

describeEmbeddedPostgres("artifacts: standalone bindings, starred and groupBy (WIR-1274)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-artifacts-standalone-bindings-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "enforce");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(activityLog);
    await db.delete(documentMemberships);
    await db.delete(projectBindings);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(projects);
    await db.delete(projectCategories);
    await db.delete(companies);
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
    instance.use("/api/companies", companyRoutes(db, {} as never));
    instance.use("/api", resourceMembershipRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function seed() {
    const [company] = await db.insert(companies).values({
      name: `Standalone bindings ${randomUUID()}`,
      issuePrefix: `S${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    }).returning();
    const companyId = company!.id;
    const [sales] = await db.insert(projectCategories).values({ companyId, name: "Sales" }).returning();
    const [delivery] = await db.insert(projectCategories).values({ companyId, name: "Delivery" }).returning();
    const [salesProject] = await db.insert(projects).values({ companyId, name: "Sales project", categoryId: sales!.id }).returning();
    const [deliveryProject] = await db.insert(projects).values({ companyId, name: "Delivery project", categoryId: delivery!.id }).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Writer", role: "engineer" }).returning();

    const ownerId = `user-${randomUUID()}`;
    const salesOperatorId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: salesOperatorId, status: "active", membershipRole: "operator" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: salesOperatorId,
      permissionKey: "projects:access",
      scope: { categoryIds: [sales!.id] },
      grantedByUserId: null,
    });

    const projectIds: Record<Bucket, string | null> = {
      sales: salesProject!.id,
      delivery: deliveryProject!.id,
      unbound: null,
    };
    const issueByBucket = {} as Record<Bucket, typeof issues.$inferSelect>;
    for (const bucket of BUCKETS) {
      const [issue] = await db.insert(issues).values({
        companyId,
        title: `${bucket} issue`,
        status: "todo",
        priority: "medium",
        projectId: projectIds[bucket],
      }).returning();
      issueByBucket[bucket] = issue!;
    }

    let tick = 0;
    const base = Date.parse("2026-03-01T00:00:00.000Z");
    const newDocument = async (title: string) => {
      const [document] = await db.insert(documents).values({
        companyId,
        title,
        latestBody: `${title} body`,
        format: "markdown",
        createdByAgentId: agent!.id,
        updatedAt: new Date(base + tick++ * 60_000),
      }).returning();
      return document!;
    };

    const ownedDocIds: Record<Bucket, string[]> = { sales: [], delivery: [], unbound: [] };
    for (let round = 0; round < DOCS_PER_ISSUE; round += 1) {
      for (const bucket of BUCKETS) {
        const document = await newDocument(`${bucket} owned ${round}`);
        await db.insert(issueDocuments).values({
          companyId,
          issueId: issueByBucket[bucket].id,
          documentId: document.id,
          key: `doc-${bucket}-${round}`,
        });
        ownedDocIds[bucket].push(document.id);
      }
    }

    const standalone = {
      deliveryBound: await newDocument("standalone delivery-bound"),
      salesBound: await newDocument("standalone sales-bound"),
      unowned: await newDocument("standalone unowned and unbound"),
    };
    await db.insert(projectBindings).values([
      { companyId, projectId: deliveryProject!.id, targetType: "document", targetId: standalone.deliveryBound.id, createdByUserId: ownerId },
      { companyId, projectId: salesProject!.id, targetType: "document", targetId: standalone.salesBound.id, createdByUserId: ownerId },
    ]);

    return {
      companyId,
      ownerId,
      salesOperatorId,
      agentId: agent!.id,
      owner: actorFor(companyId, ownerId, "owner"),
      salesOperator: actorFor(companyId, salesOperatorId, "operator"),
      issueByBucket,
      ownedDocIds,
      standalone,
    };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  type Actor = Express.Request["actor"];

  const artifactIds = (ids: string[]) => ids.map((id) => `document:${id}`);

  async function star(userId: string, companyId: string, documentIds: string[]) {
    let tick = 0;
    for (const documentId of documentIds) {
      await db.insert(documentMemberships).values({
        companyId,
        userId,
        documentId,
        starredAt: new Date(Date.parse("2026-04-01T00:00:00.000Z") + tick++ * 60_000),
      });
    }
  }

  async function listIds(actor: Actor, companyId: string, extra = "") {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = `limit=100${extra}${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await request(app(actor)).get(`/api/companies/${companyId}/artifacts?${query}`).expect(200);
      ids.push(...res.body.artifacts.map((artifact: { id: string }) => artifact.id));
      cursor = res.body.nextCursor;
    } while (cursor);
    return ids;
  }

  async function groups(actor: Actor, companyId: string, groupBy: string, extra = "") {
    const res = await request(app(actor))
      .get(`/api/companies/${companyId}/artifacts?groupBy=${groupBy}&limit=100${extra}`)
      .expect(200);
    return res.body.groups as Array<{ id: string; count: number; issue: { id: string; title: string } }>;
  }

  async function groupMembers(actor: Actor, fixture: Fixture, groupBy: string, groupIssueId: string, extra = "") {
    const res = await request(app(actor))
      .get(`/api/companies/${fixture.companyId}/artifacts?groupBy=${groupBy}&groupIssueId=${groupIssueId}&limit=100${extra}`)
      .expect(200);
    return {
      ids: res.body.artifacts.map((artifact: { id: string }) => artifact.id) as string[],
      selectedCount: res.body.selectedGroup?.count as number | undefined,
    };
  }

  describe("standalone and unowned documents in the list", () => {
    it("never lists a document that has no owner issue, bound or not, for any actor", async () => {
      const fixture = await seed();
      const standaloneIds = new Set(artifactIds(Object.values(fixture.standalone).map((doc) => doc.id)));

      for (const actor of [fixture.salesOperator, fixture.owner]) {
        const ids = await listIds(actor, fixture.companyId);
        expect(ids.filter((id) => standaloneIds.has(id))).toEqual([]);
      }
    });

    it("leaves owner results identical to the filter-off baseline", async () => {
      const fixture = await seed();
      await star(fixture.ownerId, fixture.companyId, [
        fixture.ownedDocIds.delivery[0]!,
        fixture.standalone.deliveryBound.id,
      ]);
      const enforced = {
        plain: await listIds(fixture.owner, fixture.companyId),
        starred: await listIds(fixture.owner, fixture.companyId, "&starred=true"),
      };
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const baseline = {
        plain: await listIds(fixture.owner, fixture.companyId),
        starred: await listIds(fixture.owner, fixture.companyId, "&starred=true"),
      };

      expect(enforced.plain).toHaveLength(DOCS_PER_ISSUE * BUCKETS.length);
      expect(enforced).toEqual(baseline);
    });
  });

  describe("starred variant", () => {
    it("returns exactly the visible starred documents for a Sales-only operator", async () => {
      const fixture = await seed();
      const starred = [
        fixture.ownedDocIds.sales[0]!,
        fixture.ownedDocIds.delivery[0]!,
        fixture.ownedDocIds.delivery[1]!,
        fixture.ownedDocIds.unbound[0]!,
        fixture.standalone.deliveryBound.id,
        fixture.standalone.salesBound.id,
      ];
      await star(fixture.salesOperatorId, fixture.companyId, starred);

      const ids = await listIds(fixture.salesOperator, fixture.companyId, "&starred=true");

      expect(new Set(ids)).toEqual(new Set(artifactIds([fixture.ownedDocIds.sales[0]!, fixture.ownedDocIds.unbound[0]!])));
      expect(ids).toHaveLength(2);
    });

    it("equals the plain list intersected with the user's stars", async () => {
      const fixture = await seed();
      const starred = [fixture.ownedDocIds.sales[1]!, fixture.ownedDocIds.delivery[0]!, fixture.ownedDocIds.unbound[1]!];
      await star(fixture.salesOperatorId, fixture.companyId, starred);
      const plain = await listIds(fixture.salesOperator, fixture.companyId);
      const starredArtifactIds = new Set(artifactIds(starred));

      const result = await listIds(fixture.salesOperator, fixture.companyId, "&starred=true");

      expect(new Set(result)).toEqual(new Set(plain.filter((id) => starredArtifactIds.has(id))));
      expect(result).toHaveLength(2);
    });

    it("lets the owner see the same stars unfiltered", async () => {
      const fixture = await seed();
      await star(fixture.ownerId, fixture.companyId, [fixture.ownedDocIds.delivery[0]!, fixture.ownedDocIds.sales[0]!]);

      const ids = await listIds(fixture.owner, fixture.companyId, "&starred=true");

      expect(new Set(ids)).toEqual(new Set(artifactIds([fixture.ownedDocIds.delivery[0]!, fixture.ownedDocIds.sales[0]!])));
    });
  });

  describe("groupBy variants", () => {
    it("task groups: a Sales-only operator gets no Delivery group and counts that match the plain list", async () => {
      const fixture = await seed();
      const plain = await listIds(fixture.salesOperator, fixture.companyId);

      const result = await groups(fixture.salesOperator, fixture.companyId, "task");

      expect(result.map((group) => group.issue.id).sort()).toEqual(
        [fixture.issueByBucket.sales.id, fixture.issueByBucket.unbound.id].sort(),
      );
      expect(JSON.stringify(result)).not.toContain(fixture.issueByBucket.delivery.title);
      expect(result.reduce((sum, group) => sum + group.count, 0)).toBe(plain.length);
      for (const group of result) expect(group.count).toBe(DOCS_PER_ISSUE);
    });

    it("task groups: a selected group lists exactly its members and agrees with its own count", async () => {
      const fixture = await seed();

      const sales = await groupMembers(fixture.salesOperator, fixture, "task", fixture.issueByBucket.sales.id);
      expect(new Set(sales.ids)).toEqual(new Set(artifactIds(fixture.ownedDocIds.sales)));
      expect(sales.selectedCount).toBe(sales.ids.length);

      const hidden = await groupMembers(fixture.salesOperator, fixture, "task", fixture.issueByBucket.delivery.id);
      expect(hidden.ids).toEqual([]);
      expect(hidden.selectedCount).toBeUndefined();
    });

    it("parent_task groups roll a visible child into its visible root and keep counts honest", async () => {
      const fixture = await seed();
      const [child] = await db.insert(issues).values({
        companyId: fixture.companyId,
        title: "sales child issue",
        status: "todo",
        priority: "medium",
        projectId: fixture.issueByBucket.sales.projectId,
        parentId: fixture.issueByBucket.sales.id,
      }).returning();
      const [childDoc] = await db.insert(documents).values({
        companyId: fixture.companyId,
        title: "sales child doc",
        latestBody: "child body",
        format: "markdown",
        createdByAgentId: fixture.agentId,
      }).returning();
      await db.insert(issueDocuments).values({
        companyId: fixture.companyId,
        issueId: child!.id,
        documentId: childDoc!.id,
        key: "child-doc",
      });
      const plain = await listIds(fixture.salesOperator, fixture.companyId);

      const result = await groups(fixture.salesOperator, fixture.companyId, "parent_task");

      const salesGroup = result.find((group) => group.issue.id === fixture.issueByBucket.sales.id);
      expect(salesGroup?.count).toBe(DOCS_PER_ISSUE + 1);
      expect(result.some((group) => group.issue.id === fixture.issueByBucket.delivery.id)).toBe(false);
      expect(result.reduce((sum, group) => sum + group.count, 0)).toBe(plain.length);
    });

    it("starred + groupBy counts only the visible starred documents", async () => {
      const fixture = await seed();
      await star(fixture.salesOperatorId, fixture.companyId, [
        fixture.ownedDocIds.sales[0]!,
        fixture.ownedDocIds.delivery[0]!,
        fixture.ownedDocIds.delivery[1]!,
        fixture.ownedDocIds.unbound[0]!,
        fixture.standalone.deliveryBound.id,
      ]);

      const result = await groups(fixture.salesOperator, fixture.companyId, "task", "&starred=true");

      expect(result.map((group) => [group.issue.id, group.count]).sort()).toEqual(
        [[fixture.issueByBucket.sales.id, 1], [fixture.issueByBucket.unbound.id, 1]].sort(),
      );
    });

    it("leaves owner groups identical to the filter-off baseline", async () => {
      const fixture = await seed();
      const enforced = await groups(fixture.owner, fixture.companyId, "task");
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const baseline = await groups(fixture.owner, fixture.companyId, "task");

      expect(enforced).toHaveLength(BUCKETS.length);
      expect(enforced).toEqual(baseline);
    });
  });

  describe("direct reads of a standalone document by id", () => {
    const starPath = (companyId: string, documentId: string) =>
      `/api/companies/${companyId}/resource-memberships/me/documents/${documentId}`;

    it("answers a Delivery-bound document with the random-id 404 byte for byte", async () => {
      const fixture = await seed();
      const operator = request(app(fixture.salesOperator));

      const hidden = await operator.put(starPath(fixture.companyId, fixture.standalone.deliveryBound.id)).send({ starred: true });
      const random = await operator.put(starPath(fixture.companyId, randomUUID())).send({ starred: true });

      expect(random.status).toBe(404);
      expect(hidden.status).toBe(404);
      expect(hidden.text).toBe(random.text);
      const rows = await db.select().from(documentMemberships).where(eq(documentMemberships.userId, fixture.salesOperatorId));
      expect(rows).toEqual([]);
    });

    it("still stars a Sales-bound and an unowned, unbound document", async () => {
      const fixture = await seed();
      const operator = request(app(fixture.salesOperator));

      await operator.put(starPath(fixture.companyId, fixture.standalone.salesBound.id)).send({ starred: true }).expect(200);
      await operator.put(starPath(fixture.companyId, fixture.standalone.unowned.id)).send({ starred: true }).expect(200);
    });

    it("lets the owner star the Delivery-bound document", async () => {
      const fixture = await seed();

      await request(app(fixture.owner))
        .put(starPath(fixture.companyId, fixture.standalone.deliveryBound.id))
        .send({ starred: true })
        .expect(200);
    });

    it("keeps hidden documents out of the caller's membership listing", async () => {
      const fixture = await seed();
      await star(fixture.salesOperatorId, fixture.companyId, [
        fixture.standalone.deliveryBound.id,
        fixture.standalone.salesBound.id,
        fixture.standalone.unowned.id,
      ]);

      const res = await request(app(fixture.salesOperator))
        .get(`/api/companies/${fixture.companyId}/resource-memberships/me`)
        .expect(200);

      expect(new Set(res.body.starredDocumentIds)).toEqual(
        new Set([fixture.standalone.salesBound.id, fixture.standalone.unowned.id]),
      );
      expect(Object.keys(res.body.documentStarredAt)).not.toContain(fixture.standalone.deliveryBound.id);
    });

    it("answers an unstar of a hidden document with the random-id 404", async () => {
      const fixture = await seed();
      const operator = request(app(fixture.salesOperator));

      const hidden = await operator.put(starPath(fixture.companyId, fixture.standalone.deliveryBound.id)).send({ starred: false });
      const random = await operator.put(starPath(fixture.companyId, randomUUID())).send({ starred: false });

      expect(random.status).toBe(404);
      expect(hidden.status).toBe(404);
      expect(hidden.text).toBe(random.text);
    });

    it("applies no gate in shadow mode", async () => {
      const fixture = await seed();
      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "shadow");

      await request(app(fixture.salesOperator))
        .put(starPath(fixture.companyId, fixture.standalone.deliveryBound.id))
        .send({ starred: true })
        .expect(200);
      const res = await request(app(fixture.salesOperator))
        .get(`/api/companies/${fixture.companyId}/resource-memberships/me`)
        .expect(200);
      expect(res.body.starredDocumentIds).toContain(fixture.standalone.deliveryBound.id);
    });

    it("shows the owner every starred document, and the operator everything when the mode is off", async () => {
      const fixture = await seed();
      const all = [fixture.standalone.deliveryBound.id, fixture.standalone.salesBound.id, fixture.standalone.unowned.id];
      await star(fixture.ownerId, fixture.companyId, all);
      await star(fixture.salesOperatorId, fixture.companyId, all);

      const owner = await request(app(fixture.owner)).get(`/api/companies/${fixture.companyId}/resource-memberships/me`).expect(200);
      expect(new Set(owner.body.starredDocumentIds)).toEqual(new Set(all));

      vi.stubEnv("PAPERCLIP_PROJECT_ACCESS_MODE", "off");
      const operator = await request(app(fixture.salesOperator)).get(`/api/companies/${fixture.companyId}/resource-memberships/me`).expect(200);
      expect(new Set(operator.body.starredDocumentIds)).toEqual(new Set(all));
      await request(app(fixture.salesOperator))
        .put(starPath(fixture.companyId, fixture.standalone.deliveryBound.id))
        .send({ starred: false })
        .expect(200);
    });
  });
});
