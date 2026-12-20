import { and, eq, inArray } from "drizzle-orm";
import { heartbeatRuns, issues, projectBindings, projects, type Db } from "@paperclipai/db";
import type { ProjectBindingTargetType } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { projectAccessMode } from "./project-visibility.js";
import { runContextSnapshotString } from "./tool-access-policy.js";

/**
 * The one connector visibility rule: connector C is usable by agent A iff C is
 * unbound, or `projects(C) ∩ (projects(A) ∪ {project of A's current run issue})`
 * is not empty.
 */
export function connectorUsableByAgent(input: {
  connectorProjectIds: Iterable<string>;
  agentProjectIds: Iterable<string>;
  runProjectId?: string | null;
}): boolean {
  const connectorProjectIds = new Set(input.connectorProjectIds);
  if (connectorProjectIds.size === 0) return true;
  if (input.runProjectId && connectorProjectIds.has(input.runProjectId)) return true;
  for (const projectId of input.agentProjectIds) {
    if (connectorProjectIds.has(projectId)) return true;
  }
  return false;
}

/** Projects an agent belongs to: its `project_bindings` rows plus the projects it leads. */
export async function loadAgentProjectIds(db: Db, companyId: string, agentId: string): Promise<Set<string>> {
  const [bound, led] = await Promise.all([
    db
      .select({ projectId: projectBindings.projectId })
      .from(projectBindings)
      .where(and(
        eq(projectBindings.companyId, companyId),
        eq(projectBindings.targetType, "agent" satisfies ProjectBindingTargetType),
        eq(projectBindings.targetId, agentId),
      )),
    db
      .select({ projectId: projects.id })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.leadAgentId, agentId))),
  ]);
  return new Set([...bound, ...led].map((row) => row.projectId));
}

/**
 * The project of the run's stored context: the heartbeat snapshot's project, else the
 * project of the run's bound issue. Session creation lets the caller supply an issue or
 * project when the run stored none, so a caller-supplied value is never used here.
 */
export async function loadStoredRunProjectId(
  db: Db,
  input: { companyId: string; agentId: string; runId?: string | null },
): Promise<string | null> {
  if (!input.runId) return null;
  const [run] = await db
    .select({ projectId: runContextSnapshotString("projectId"), issueId: boundRunIssueIdSql() })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, input.runId),
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
    ))
    .limit(1);
  if (!run) return null;
  if (run.projectId) return run.projectId;
  if (!run.issueId) return null;
  const [issue] = await db
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(and(eq(issues.id, run.issueId), eq(issues.companyId, input.companyId)))
    .limit(1);
  return issue?.projectId ?? null;
}

/** Projects each connection is bound to. Connections absent from the map are unbound. */
export async function loadConnectorProjectIds(
  db: Db,
  companyId: string,
  connectionIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const byConnection = new Map<string, Set<string>>();
  if (connectionIds.length === 0) return byConnection;
  const rows = await db
    .select({ targetId: projectBindings.targetId, projectId: projectBindings.projectId })
    .from(projectBindings)
    .where(and(
      eq(projectBindings.companyId, companyId),
      eq(projectBindings.targetType, "tool_connection" satisfies ProjectBindingTargetType),
      inArray(projectBindings.targetId, [...connectionIds]),
    ));
  for (const row of rows) {
    const projectIds = byConnection.get(row.targetId) ?? new Set<string>();
    projectIds.add(row.projectId);
    byConnection.set(row.targetId, projectIds);
  }
  return byConnection;
}

/**
 * The subset of `connectionIds` the agent may use. `off` returns every id
 * without touching the database. `shadow` logs what `enforce` would hide and
 * returns every id. `enforce` hides connectors bound only to projects the
 * agent is outside of, and fails closed on a lookup error.
 */
export async function connectionIdsUsableByAgent(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId?: string | null;
    connectionIds: readonly string[];
  },
): Promise<Set<string>> {
  const all = new Set(input.connectionIds);
  const mode = projectAccessMode();
  if (mode === "off" || all.size === 0) return all;
  try {
    const bindings = await loadConnectorProjectIds(db, input.companyId, input.connectionIds);
    if (bindings.size === 0) return all;
    const [agentProjectIds, runProjectId] = await Promise.all([
      loadAgentProjectIds(db, input.companyId, input.agentId),
      loadStoredRunProjectId(db, input),
    ]);
    const hidden = input.connectionIds.filter((connectionId) => {
      const connectorProjectIds = bindings.get(connectionId);
      return connectorProjectIds !== undefined && !connectorUsableByAgent({
        connectorProjectIds,
        agentProjectIds,
        runProjectId,
      });
    });
    if (mode === "shadow") {
      if (hidden.length > 0) {
        logger.info({
          event: "connector_project_visibility_shadow_deny",
          companyId: input.companyId,
          agentId: input.agentId,
          connectionIds: [...new Set(hidden)],
        }, "Connector project visibility would hide these connectors (shadow mode; allowed)");
      }
      return all;
    }
    for (const connectionId of hidden) all.delete(connectionId);
    return all;
  } catch (err) {
    if (mode !== "shadow") throw err;
    logger.warn({
      err,
      event: "connector_project_visibility_shadow_error",
      companyId: input.companyId,
      agentId: input.agentId,
    }, "Connector project visibility check failed in shadow mode; allowed");
    return all;
  }
}
