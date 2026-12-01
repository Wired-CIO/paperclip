import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { accessService } from "../services/access.js";
import { agentService } from "../services/agents.js";
import { projectAccessMode } from "../services/project-visibility.js";
import { isProjectVisibilityDenial, issueListProjectVisibility } from "./authz.js";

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
