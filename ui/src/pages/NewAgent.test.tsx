// @vitest-environment jsdom
// WiredCIO fork: upstream pruned its New Agent jsdom suite; only the fork's
// project-bindings cases (WIR-211) remain here.
import { act } from "react";
import { describe, expect, it } from "vitest";
import { projectAccess, api, container, click, fill, render } from "./NewAgent.test-support";

describe("New agent setup", () => {
  it("binds the new agent to the selected projects without dropping existing bindings", async () => {
    projectAccess.boardAccess = {
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", membershipRole: "admin" }],
    };
    projectAccess.listBindings.mockResolvedValue({
      bindings: [{ id: "b-1", companyId: "company-1", projectId: "project-1", targetType: "skill", targetId: "skill-1" }],
    });
    await render("paperclip_runner", "opencode");
    await fill("Model", "openrouter/anthropic/claude-sonnet-4.6");
    const checkbox = container.querySelector('[aria-label="Bind to Borealis"]') as HTMLButtonElement;
    expect(checkbox).toBeTruthy();
    await act(async () => checkbox.click());
    await click("Finish setup");
    expect(api.hire).toHaveBeenCalledTimes(1);
    // The mocked hire echoes the client-generated setupAgentId as the agent id.
    const createdAgentId = api.hire.mock.calls[0][1].setupAgentId;
    expect(projectAccess.putBindings).toHaveBeenCalledWith("company-1", [
      { projectId: "project-1", targetType: "skill", targetId: "skill-1" },
      { projectId: "project-2", targetType: "agent", targetId: createdAgentId },
    ]);
  });
  it("hides the projects picker from non-admins and writes no bindings", async () => {
    await render("paperclip_runner", "opencode");
    expect(container.querySelector('[aria-label="Bind to Apollo"]')).toBeNull();
    await fill("Model", "openrouter/anthropic/claude-sonnet-4.6");
    await click("Finish setup");
    expect(api.hire).toHaveBeenCalledTimes(1);
    expect(projectAccess.listBindings).not.toHaveBeenCalled();
    expect(projectAccess.putBindings).not.toHaveBeenCalled();
  });
  it("keeps the created agent when saving project bindings fails", async () => {
    projectAccess.boardAccess = { isInstanceAdmin: true, memberships: [] };
    projectAccess.putBindings.mockRejectedValue(new Error("boom"));
    await render("paperclip_runner", "opencode");
    await fill("Model", "openrouter/anthropic/claude-sonnet-4.6");
    await act(async () => (container.querySelector('[aria-label="Bind to Apollo"]') as HTMLButtonElement).click());
    await click("Finish setup");
    expect(api.hire).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Your agent is ready");
    expect(container.textContent).toContain("could not be added to the selected projects: boom");
  });
});
