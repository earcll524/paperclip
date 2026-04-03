function truncateSummaryText(value: unknown, maxLength = 500) {
  if (typeof value !== "string") return null;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function readNumericField(record: Record<string, unknown>, key: string) {
  return key in record ? record[key] ?? null : undefined;
}

export function summarizeHeartbeatRunResultJson(
  resultJson: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) {
    return null;
  }

  const summary: Record<string, unknown> = {};
  const textFields = ["summary", "result", "message", "error"] as const;
  for (const key of textFields) {
    const value = truncateSummaryText(resultJson[key]);
    if (value !== null) {
      summary[key] = value;
    }
  }

  const numericFieldAliases = ["total_cost_usd", "cost_usd", "costUsd"] as const;
  for (const key of numericFieldAliases) {
    const value = readNumericField(resultJson, key);
    if (value !== undefined && value !== null) {
      summary[key] = value;
    }
  }

  const continuity =
    resultJson.continuity && typeof resultJson.continuity === "object" && !Array.isArray(resultJson.continuity)
      ? (resultJson.continuity as Record<string, unknown>)
      : null;
  const continuityStatus = continuity && typeof continuity.status === "string" ? continuity.status : null;
  if (continuity && continuityStatus) {
    summary.continuity = {
      status: continuityStatus,
      explicitIssueId: typeof continuity.explicitIssueId === "string" ? continuity.explicitIssueId : null,
      assignedOpenIssueCount:
        typeof continuity.assignedOpenIssueCount === "number" ? continuity.assignedOpenIssueCount : 0,
      assignedOpenIssueIds: Array.isArray(continuity.assignedOpenIssueIds)
        ? continuity.assignedOpenIssueIds.filter((value) => typeof value === "string").slice(0, 10)
        : [],
      boardMutationDetected: continuity.boardMutationDetected === true,
      hadExplicitIssueContext: continuity.hadExplicitIssueContext === true,
      operatorMode: continuity.operatorMode === true,
      recentNoMutationCount:
        typeof continuity.recentNoMutationCount === "number" ? continuity.recentNoMutationCount : 0,
      repeatedWithinLookback: continuity.repeatedWithinLookback === true,
    };
  }

  return Object.keys(summary).length > 0 ? summary : null;
}
