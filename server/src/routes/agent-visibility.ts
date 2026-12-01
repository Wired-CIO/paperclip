import type { Request, RequestHandler } from "express";
import { agents, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { accessService } from "../services/access.js";
import { agentService } from "../services/agents.js";
import { projectAccessMode } from "../services/project-visibility.js";
import { hasCompanyAccess, isProjectVisibilityDenial, issueListProjectVisibility } from "./authz.js";

/** True when enforce mode hides this agent from the caller; off mode makes no query. */
export async function isAgentHiddenFromActor(req: Request, db: Db, agent: { id: string; companyId: string }) {
  if (req.actor.type !== "board" || projectAccessMode() === "off") return false;
  const decision = await accessService(db).decide({
    actor: req.actor,
    action: "agent:read",
    resource: { type: "agent", companyId: agent.companyId, agentId: agent.id },
  });
  return isProjectVisibilityDenial(decision);
}

/** Agents the caller cannot see, or null (no query) when nothing is hidden from them. */
export async function hiddenAgentIdsForActor(req: Request, db: Db, companyId: string) {
  const projectVisibility = await issueListProjectVisibility(req, db, companyId, { includeCloudTenant: true });
  if (!projectVisibility || projectVisibility.kind === "unrestricted") return null;
  return agentService(db).hiddenAgentIds(companyId, projectVisibility);
}

const AGENT_SCOPED_PATH = /^(?:\/companies\/[^/]+)?\/agents\/\s*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*(?:\/|$)/i;

function decodedPath(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Answers 404 for any `/agents/:id/...` or `/companies/:cid/agents/:id/...`
 * request that targets an agent hidden from the caller, before the route's own
 * permission checks can answer differently. Mount it ahead of every router so a
 * new agent-scoped route is covered by default. Off mode and non-board actors
 * pass through without a query.
 */
export function agentProjectVisibilityGuard(db: Db): RequestHandler {
  return async (req, res, next) => {
    try {
      if (req.actor.type !== "board" || projectAccessMode() === "off") return next();
      const match = AGENT_SCOPED_PATH.exec(decodedPath(req.path));
      if (!match) return next();
      const [agent] = await db
        .select({ id: agents.id, companyId: agents.companyId })
        .from(agents)
        .where(eq(agents.id, match[1]!.toLowerCase()));
      if (agent && hasCompanyAccess(req, agent.companyId) && (await isAgentHiddenFromActor(req, db, agent))) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
