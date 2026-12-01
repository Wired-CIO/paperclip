import type { AgentInvalidOrgChainAncestor, AgentOrgChainHealth } from "@paperclipai/shared";

const HIDDEN_ANCESTRY_GUIDANCE =
  "This agent's reporting chain passes through an agent outside your project access. Ask a company owner to review it.";

type WithAncestry = { reportsTo?: string | null; orgChainHealth?: AgentOrgChainHealth };

/**
 * An agent the viewer can see may still report through an agent the viewer
 * cannot. Drop every field that would name such an ancestor: `reportsTo`, the
 * org-chain entries from the first hidden ancestor up, and any invalid or
 * paused ancestor that is hidden. Health status and reason are kept, so the
 * viewer still learns the chain needs attention without learning who is in it.
 */
export function redactHiddenAncestry<T extends object | null>(agent: T, hidden: ReadonlySet<string> | null | undefined): T {
  if (!agent || !hidden || hidden.size === 0) return agent;
  const source = agent as WithAncestry;
  const next: WithAncestry = { ...source };
  if (source.reportsTo && hidden.has(source.reportsTo)) next.reportsTo = null;
  if (source.orgChainHealth) next.orgChainHealth = redactOrgChainHealth(source.orgChainHealth, hidden);
  return next as T;
}

export function truncateChainAtHidden<T extends { id: string }>(
  chain: readonly T[],
  hidden: ReadonlySet<string> | null | undefined,
): T[] {
  if (!hidden || hidden.size === 0) return [...chain];
  const cut = chain.findIndex((entry) => hidden.has(entry.id));
  return cut === -1 ? [...chain] : chain.slice(0, cut);
}

function redactOrgChainHealth(health: AgentOrgChainHealth, hidden: ReadonlySet<string>): AgentOrgChainHealth {
  const cut = health.fullChain.findIndex((entry) => entry.relation === "ancestor" && hidden.has(entry.id));
  const names = (ancestor: AgentInvalidOrgChainAncestor) => hidden.has(ancestor.id);
  const touched =
    cut !== -1 ||
    health.fullChain.some((entry) => entry.reportsTo && hidden.has(entry.reportsTo)) ||
    Boolean(health.firstInvalidAncestor && names(health.firstInvalidAncestor)) ||
    health.invalidAncestors.some(names) ||
    Boolean(health.pausedAncestors?.some(names));
  if (!touched) return health;

  const fullChain = (cut === -1 ? health.fullChain : health.fullChain.slice(0, cut)).map((entry) =>
    entry.reportsTo && hidden.has(entry.reportsTo) ? { ...entry, reportsTo: null } : entry,
  );
  const firstInvalidHidden = Boolean(health.firstInvalidAncestor && names(health.firstInvalidAncestor));
  const pausedHidden = Boolean(health.pausedAncestors?.[0] && names(health.pausedAncestors[0]));
  const redacted: AgentOrgChainHealth = {
    ...health,
    fullChain,
    firstInvalidAncestor: firstInvalidHidden ? null : health.firstInvalidAncestor,
    invalidAncestors: health.invalidAncestors.filter((ancestor) => !names(ancestor)),
    repairGuidance: firstInvalidHidden ? HIDDEN_ANCESTRY_GUIDANCE : health.repairGuidance,
  };
  if (health.pausedAncestors) redacted.pausedAncestors = health.pausedAncestors.filter((ancestor) => !names(ancestor));
  if (pausedHidden) redacted.escalationWarning = HIDDEN_ANCESTRY_GUIDANCE;
  return redacted;
}
