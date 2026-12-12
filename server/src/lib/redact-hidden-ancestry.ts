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
  if (cut === -1 && !health.fullChain.some((entry) => entry.reportsTo && hidden.has(entry.reportsTo))) return health;

  // Everything at or above the first hidden ancestor goes: a visible manager above it would imply the hidden link.
  const fullChain = (cut === -1 ? health.fullChain : health.fullChain.slice(0, cut)).map((entry) =>
    entry.reportsTo && hidden.has(entry.reportsTo) ? { ...entry, reportsTo: null } : entry,
  );
  const kept = new Set(fullChain.map((entry) => entry.id));
  const keep = (ancestor: AgentInvalidOrgChainAncestor) => kept.has(ancestor.id);
  const invalidAncestors = health.invalidAncestors.filter(keep);
  const redacted: AgentOrgChainHealth = {
    ...health,
    fullChain,
    firstInvalidAncestor: invalidAncestors[0] ?? null,
    invalidAncestors,
  };
  if (health.firstInvalidAncestor && !keep(health.firstInvalidAncestor)) redacted.repairGuidance = HIDDEN_ANCESTRY_GUIDANCE;
  if (health.pausedAncestors) {
    redacted.pausedAncestors = health.pausedAncestors.filter(keep);
    if (health.escalationWarning && redacted.pausedAncestors[0]?.id !== health.pausedAncestors[0]?.id) {
      redacted.escalationWarning = HIDDEN_ANCESTRY_GUIDANCE;
    }
  }
  return redacted;
}
