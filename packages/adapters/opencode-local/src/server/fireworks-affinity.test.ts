import { describe, expect, it } from "vitest";
import { buildFireworksAffinitySeed, buildFireworksAffinitySeedPreview } from "./fireworks-affinity.js";

describe("buildFireworksAffinitySeed", () => {
  it("prefers task ids over other affinity sources", () => {
    const result = buildFireworksAffinitySeed({
      taskId: "TASK-123",
      issueId: "ISSUE-1",
      linkedIssueIds: ["ISSUE-2", "ISSUE-3"],
      workspaceId: "workspace-1",
      agentId: "agent-1",
      cwd: "/tmp/project",
    });

    expect(result).toEqual({
      seed: "task:TASK-123",
      source: "task",
    });
  });

  it("normalizes linked issue ids before deriving the seed", () => {
    const left = buildFireworksAffinitySeed({
      linkedIssueIds: ["ISSUE-3", "ISSUE-1", "ISSUE-3", "ISSUE-2"],
      agentId: "agent-1",
      cwd: "/tmp/project",
    });
    const right = buildFireworksAffinitySeed({
      linkedIssueIds: ["ISSUE-2", "ISSUE-1", "ISSUE-3"],
      agentId: "agent-1",
      cwd: "/tmp/project",
    });

    expect(left).toEqual({
      seed: "linked_issues:ISSUE-1,ISSUE-2,ISSUE-3",
      source: "linked_issues",
    });
    expect(right).toEqual(left);
  });

  it("falls back to workspace, agent, and cwd when no issue context exists", () => {
    const result = buildFireworksAffinitySeed({
      workspaceId: "workspace-9",
      agentId: "agent-1",
      cwd: "/tmp/project",
    });

    expect(result).toEqual({
      seed: "workspace_agent_cwd:workspace-9::agent-1::/tmp/project",
      source: "workspace_agent_cwd",
    });
  });
});

describe("buildFireworksAffinitySeedPreview", () => {
  it("returns a stable redacted preview", () => {
    const seed = "issue:LOG-123";
    const preview = buildFireworksAffinitySeedPreview(seed);

    expect(preview).toHaveLength(12);
    expect(preview).toBe(buildFireworksAffinitySeedPreview(seed));
    expect(preview).not.toContain("LOG-123");
  });
});
