import { createHash } from "node:crypto";

export type FireworksAffinitySeedSource =
  | "task"
  | "issue"
  | "linked_issues"
  | "workspace_agent_cwd";

export type FireworksAffinitySeedInput = {
  taskId?: string | null;
  issueId?: string | null;
  linkedIssueIds?: string[];
  workspaceId?: string | null;
  agentId: string;
  cwd: string;
};

function trimToNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLinkedIssueIds(issueIds: string[] | undefined): string[] {
  return [...new Set((issueIds ?? []).map((value) => value.trim()).filter(Boolean))].sort();
}

export function buildFireworksAffinitySeed(
  input: FireworksAffinitySeedInput,
): { seed: string; source: FireworksAffinitySeedSource } {
  const taskId = trimToNull(input.taskId);
  if (taskId) return { seed: `task:${taskId}`, source: "task" };

  const issueId = trimToNull(input.issueId);
  if (issueId) return { seed: `issue:${issueId}`, source: "issue" };

  const linkedIssueIds = normalizeLinkedIssueIds(input.linkedIssueIds);
  if (linkedIssueIds.length > 0) {
    return {
      seed: `linked_issues:${linkedIssueIds.join(",")}`,
      source: "linked_issues",
    };
  }

  const workspaceId = trimToNull(input.workspaceId);
  const fallbackParts = [workspaceId, input.agentId.trim(), input.cwd.trim()].filter(Boolean);
  return {
    seed: `workspace_agent_cwd:${fallbackParts.join("::")}`,
    source: "workspace_agent_cwd",
  };
}

export function buildFireworksAffinitySeedPreview(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 12);
}
