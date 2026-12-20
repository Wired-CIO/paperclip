import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Db, connectionGrants, createDb, getEmbeddedPostgresTestSupport, heartbeatRuns, issues, projectBindings,
  projects, startEmbeddedPostgresTestDatabase, toolCatalogEntries, toolConnections,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  connectionIdsUsableByAgent,
  connectorUsableByAgent,
  loadAgentProjectIds,
  loadStoredRunProjectId,
} from "../services/connector-project-visibility.js";
import { logger } from "../middleware/logger.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { createListingFixture, recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

describe("connectorUsableByAgent", () => {
  it("allows an unbound connector for every agent", () => {
    expect(connectorUsableByAgent({ connectorProjectIds: [], agentProjectIds: [] })).toBe(true);
    expect(connectorUsableByAgent({ connectorProjectIds: [], agentProjectIds: ["sales"], runProjectId: "sales" })).toBe(true);
  });

  it("allows a bound connector when the agent belongs to one of its projects", () => {
    expect(connectorUsableByAgent({ connectorProjectIds: ["delivery", "ops"], agentProjectIds: ["ops", "sales"] })).toBe(true);
  });

  it("hides a bound connector from an agent outside its projects", () => {
    expect(connectorUsableByAgent({ connectorProjectIds: ["delivery"], agentProjectIds: ["sales"], runProjectId: "sales" })).toBe(false);
    expect(connectorUsableByAgent({ connectorProjectIds: ["delivery"], agentProjectIds: [], runProjectId: null })).toBe(false);
  });

  it("allows a bound connector when the current run issue is in one of its projects", () => {
    expect(connectorUsableByAgent({ connectorProjectIds: ["delivery"], agentProjectIds: ["sales"], runProjectId: "delivery" })).toBe(true);
    expect(connectorUsableByAgent({ connectorProjectIds: ["delivery"], agentProjectIds: [], runProjectId: "delivery" })).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("connector project visibility", () => {
  let db!: ReturnType<typeof createDb>;
  let temp!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const originalMode = process.env.PAPERCLIP_PROJECT_ACCESS_MODE;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-connector-project-visibility-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => { await temp?.cleanup(); });
  beforeEach(() => { process.env.PAPERCLIP_PROJECT_ACCESS_MODE = "enforce"; });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.PAPERCLIP_PROJECT_ACCESS_MODE;
    else process.env.PAPERCLIP_PROJECT_ACCESS_MODE = originalMode;
  });

  // The fixture's own project is Delivery, with a Delivery issue and run.
  // Connection 0 is bound to Delivery, 1 to Sales, 2 is unbound. The agent is bound to Sales.
  async function setup() {
    const fixture = await createListingFixture(db, 12, { broadBindings: false, connectionCount: 3 });
    const { company, agent } = fixture;
    // Write tools list as require_approval; read tools need a profile this fixture does not bind.
    await db.update(toolCatalogEntries).set({ riskLevel: "write", isReadOnly: false, isWrite: true })
      .where(eq(toolCatalogEntries.companyId, company.id));
    const delivery = fixture.project;
    const sales = await db.insert(projects).values({ companyId: company.id, name: `Sales ${randomUUID()}` })
      .returning().then((rows) => rows[0]!);
    const connections = await db.select().from(toolConnections).where(eq(toolConnections.companyId, company.id))
      .orderBy(toolConnections.name);
    const [deliveryConnection, salesConnection, unboundConnection] = connections as [
      typeof connections[number], typeof connections[number], typeof connections[number],
    ];
    await db.insert(connectionGrants).values(connections.map((connection) => ({
      companyId: company.id, connectionId: connection.id, kind: "organization" as const, status: "active" as const, isDefault: true,
    })));
    await db.insert(projectBindings).values([
      { companyId: company.id, projectId: delivery.id, targetType: "tool_connection" as const, targetId: deliveryConnection.id, createdByUserId: "test" },
      { companyId: company.id, projectId: sales.id, targetType: "tool_connection" as const, targetId: salesConnection.id, createdByUserId: "test" },
      { companyId: company.id, projectId: sales.id, targetType: "agent" as const, targetId: agent.id, createdByUserId: "test" },
    ]);
    const salesIssue = await db.insert(issues).values({
      companyId: company.id, projectId: sales.id, title: "Sales work", status: "in_progress", assigneeAgentId: agent.id,
    }).returning().then((rows) => rows[0]!);
    const salesRun = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, invocationSource: "assignment", status: "running",
      contextSnapshot: { issueId: salesIssue.id, projectId: sales.id },
    }).returning().then((rows) => rows[0]!);
    return { fixture, delivery, sales, salesIssue, salesRun, deliveryConnection, salesConnection, unboundConnection };
  }

  async function discoveredConnectionIds(gatewayDb: typeof db, input: { companyId: string; agentId: string; runId: string; issueId: string }) {
    const gateway = createToolGatewayService(gatewayDb);
    const session = await gateway.createSession(input);
    const tools = await gateway.listToolsForSession(session.token);
    return new Set(tools.flatMap((tool) => (tool.connectionId ? [tool.connectionId] : [])));
  }

  it("hides a Delivery-bound connector from a Sales-bound agent working a Sales issue", async () => {
    const s = await setup();
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id, issueId: s.salesIssue.id,
    });
    expect(ids).toEqual(new Set([s.salesConnection.id, s.unboundConnection.id]));
  });

  it("shows the Delivery-bound connector to the same agent working a Delivery issue", async () => {
    const s = await setup();
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.fixture.run.id, issueId: s.fixture.issue.id,
    });
    expect(ids).toEqual(new Set([s.deliveryConnection.id, s.salesConnection.id, s.unboundConnection.id]));
  });

  it("leaves unbound connectors visible to an agent with no project", async () => {
    const s = await setup();
    await db.delete(projectBindings).where(eq(projectBindings.targetId, s.fixture.agent.id));
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id, issueId: s.salesIssue.id,
    });
    expect(ids).toEqual(new Set([s.salesConnection.id, s.unboundConnection.id]));
  });

  it("treats a project the agent leads as one of its projects", async () => {
    const s = await setup();
    await db.update(projects).set({ leadAgentId: s.fixture.agent.id }).where(eq(projects.id, s.delivery.id));
    expect(await loadAgentProjectIds(db, s.fixture.company.id, s.fixture.agent.id))
      .toEqual(new Set([s.sales.id, s.delivery.id]));
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id, issueId: s.salesIssue.id,
    });
    expect(ids.has(s.deliveryConnection.id)).toBe(true);
  });

  it("changes nothing and adds no project_bindings queries when the mode is off", async () => {
    process.env.PAPERCLIP_PROJECT_ACCESS_MODE = "off";
    const s = await setup();
    const recorded = recordingDb(db);
    const ids = await discoveredConnectionIds(recorded.db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id, issueId: s.salesIssue.id,
    });
    expect(ids).toEqual(new Set([s.deliveryConnection.id, s.salesConnection.id, s.unboundConnection.id]));
    expect(recorded.statements.filter((statement) => statement.includes("project_bindings"))).toEqual([]);
  });

  it("only logs in shadow mode", async () => {
    process.env.PAPERCLIP_PROJECT_ACCESS_MODE = "shadow";
    const s = await setup();
    const ids = await connectionIdsUsableByAgent(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id,
      connectionIds: [s.deliveryConnection.id, s.salesConnection.id, s.unboundConnection.id],
    });
    expect(ids).toEqual(new Set([s.deliveryConnection.id, s.salesConnection.id, s.unboundConnection.id]));
  });

  it("ignores an issue the caller names when the run stored no context", async () => {
    const s = await setup();
    const bareRun = await db.insert(heartbeatRuns).values({
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, invocationSource: "on_demand", status: "running",
      contextSnapshot: {},
    }).returning().then((rows) => rows[0]!);
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: bareRun.id, issueId: s.fixture.issue.id,
    });
    expect(ids).toEqual(new Set([s.salesConnection.id, s.unboundConnection.id]));
  });

  it("falls back to the project of the run's bound issue when the snapshot has no project", async () => {
    const s = await setup();
    const deliveryIssueRun = await db.insert(heartbeatRuns).values({
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, invocationSource: "assignment", status: "running",
      contextSnapshot: { issueId: s.fixture.issue.id },
    }).returning().then((rows) => rows[0]!);
    const ids = await discoveredConnectionIds(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: deliveryIssueRun.id, issueId: s.fixture.issue.id,
    });
    expect(ids).toEqual(new Set([s.deliveryConnection.id, s.salesConnection.id, s.unboundConnection.id]));
    expect(await loadStoredRunProjectId(db, {
      companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: deliveryIssueRun.id,
    })).toBe(s.delivery.id);
  });

  it("reads no run project for another agent's run", async () => {
    const s = await setup();
    expect(await loadStoredRunProjectId(db, {
      companyId: s.fixture.company.id, agentId: randomUUID(), runId: s.salesRun.id,
    })).toBeNull();
  });

  describe("when a lookup fails", () => {
    // select call 1 reads connector bindings; calls 2 and 3 read the agent's projects; call 4 reads the run.
    function failingOnSelect(failAt: number): Db {
      let calls = 0;
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "select") return Reflect.get(target, prop, receiver);
          return (...args: unknown[]) => {
            calls += 1;
            if (calls === failAt) throw new Error("lookup failed");
            return (target.select as (...a: unknown[]) => unknown)(...args);
          };
        },
      }) as Db;
    }

    for (const [label, failAt] of [["connector binding", 1], ["agent project", 2], ["run context", 4]] as const) {
      it(`rejects in enforce mode when the ${label} lookup fails`, async () => {
        const s = await setup();
        await expect(connectionIdsUsableByAgent(failingOnSelect(failAt), {
          companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id,
          connectionIds: [s.deliveryConnection.id, s.unboundConnection.id],
        })).rejects.toThrow("lookup failed");
      });

      it(`allows everything and warns in shadow mode when the ${label} lookup fails`, async () => {
        process.env.PAPERCLIP_PROJECT_ACCESS_MODE = "shadow";
        const s = await setup();
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        try {
          const connectionIds = [s.deliveryConnection.id, s.unboundConnection.id];
          const ids = await connectionIdsUsableByAgent(failingOnSelect(failAt), {
            companyId: s.fixture.company.id, agentId: s.fixture.agent.id, runId: s.salesRun.id, connectionIds,
          });
          expect(ids).toEqual(new Set(connectionIds));
          expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ event: "connector_project_visibility_shadow_error" }),
            expect.any(String),
          );
        } finally {
          warn.mockRestore();
        }
      });
    }
  });
});
