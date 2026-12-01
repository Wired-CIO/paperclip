import { describe, expect, it } from "vitest";
import { getAgentOrgChainHealth } from "@paperclipai/shared";
import { redactHiddenAncestry, truncateChainAtHidden } from "../lib/redact-hidden-ancestry.js";

const agent = (id: string, reportsTo: string | null, status = "active") => ({
  id,
  companyId: "c",
  name: `agent-${id}`,
  status,
  reportsTo,
});

function row(self: ReturnType<typeof agent>, all: ReturnType<typeof agent>[]) {
  return { ...self, orgChainHealth: getAgentOrgChainHealth({ agent: self, agents: all }) };
}

describe("redactHiddenAncestry", () => {
  const boss = agent("boss", null);
  const mid = agent("mid", "boss");
  const leaf = agent("leaf", "mid");
  const all = [boss, mid, leaf];

  it("returns the same object when nothing is hidden", () => {
    const value = row(leaf, all);
    expect(redactHiddenAncestry(value, null)).toBe(value);
    expect(redactHiddenAncestry(value, new Set())).toBe(value);
    expect(redactHiddenAncestry(value, new Set(["unrelated"]))).toEqual(value);
  });

  it("nulls reportsTo and truncates the chain at the first hidden ancestor", () => {
    const out = redactHiddenAncestry(row(leaf, all), new Set(["mid"]));
    expect(out.reportsTo).toBeNull();
    expect(out.orgChainHealth.fullChain.map((entry) => entry.id)).toEqual(["leaf"]);
    expect(out.orgChainHealth.fullChain[0]!.reportsTo).toBeNull();
    expect(JSON.stringify(out)).not.toContain("mid");
  });

  it("drops a hidden terminated ancestor but keeps the invalid status", () => {
    const terminated = agent("mid", "boss", "terminated");
    const out = redactHiddenAncestry(row(leaf, [boss, terminated, leaf]), new Set(["mid"]));
    expect(out.orgChainHealth.status).toBe("invalid_org_chain");
    expect(out.orgChainHealth.firstInvalidAncestor).toBeNull();
    expect(out.orgChainHealth.invalidAncestors).toEqual([]);
    expect(out.orgChainHealth.repairGuidance).not.toContain("mid");
    expect(JSON.stringify(out)).not.toContain("mid");
  });

  it("drops a hidden paused ancestor and its escalation warning", () => {
    const paused = agent("mid", "boss", "paused");
    const out = redactHiddenAncestry(row(leaf, [boss, paused, leaf]), new Set(["mid"]));
    expect(out.orgChainHealth.pausedAncestors).toEqual([]);
    expect(out.orgChainHealth.escalationWarning).not.toContain("mid");
    expect(JSON.stringify(out)).not.toContain("mid");
  });

  it("drops visible invalid ancestors that sit above a hidden one", () => {
    const terminated = agent("boss", null, "terminated");
    const out = redactHiddenAncestry(row(leaf, [terminated, mid, leaf]), new Set(["mid"]));
    expect(out.orgChainHealth.status).toBe("invalid_org_chain");
    expect(out.orgChainHealth.firstInvalidAncestor).toBeNull();
    expect(out.orgChainHealth.invalidAncestors).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("boss");
    expect(JSON.stringify(out)).not.toContain("mid");
  });

  it("leaves a visible chain with a visible invalid ancestor alone", () => {
    const terminated = agent("boss", null, "terminated");
    const value = row(leaf, [terminated, mid, leaf]);
    expect(redactHiddenAncestry(value, new Set(["elsewhere"]))).toEqual(value);
  });
});

describe("truncateChainAtHidden", () => {
  it("cuts at the first hidden entry", () => {
    const chain = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(truncateChainAtHidden(chain, new Set(["b"]))).toEqual([{ id: "a" }]);
    expect(truncateChainAtHidden(chain, null)).toEqual(chain);
  });
});
