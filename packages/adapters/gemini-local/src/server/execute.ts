import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  buildPaperclipEnv,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePaperclipSkillSymlink,
  joinPromptSections,
  ensurePathInEnv,
  listPaperclipSkillEntries,
  normalizeAdapterEnvBindings,
  removeMaintainerOnlySkillSymlinks,
  parseObject,
  resolvePaperclipApiKeyMode,
  resolveAdapterEnvString,
  buildExplicitPaperclipResumeKey,
  applyPaperclipAuthPreference,
  redactEnvForLogs,
  renderTemplate,
  runChildProcess,
  verifyPaperclipAgentIdentity,
} from "@paperclipai/adapter-utils/server-utils";
import { DEFAULT_GEMINI_LOCAL_MODEL } from "../index.js";
import {
  detectGeminiCapacityExhausted,
  describeGeminiFailure,
  detectGeminiAuthRequired,
  isGeminiTurnLimitResult,
  isGeminiUnknownSessionError,
  parseGeminiJsonl,
} from "./parse.js";
import { firstNonEmptyLine } from "./utils.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function hasNonEmptyEnvValue(env: Record<string, string>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function resolveGeminiBillingType(env: Record<string, string>): "api" | "subscription" {
  return hasNonEmptyEnvValue(env, "GEMINI_API_KEY") || hasNonEmptyEnvValue(env, "GOOGLE_API_KEY")
    ? "api"
    : "subscription";
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

function renderApiAccessNote(env: Record<string, string>): string {
  if (!hasNonEmptyEnvValue(env, "PAPERCLIP_API_URL") || !hasNonEmptyEnvValue(env, "PAPERCLIP_API_KEY")) return "";
  const expectedAgentId = env.PAPERCLIP_AGENT_ID || "<expected-agent-id>";
  const expectedAgentName = env.PAPERCLIP_AGENT_NAME || "<expected-agent-name>";
  return [
    "Paperclip API access note:",
    "This adapter executes fenced bash blocks. Use bash with curl for Paperclip API requests instead of structured tool calls.",
    "Identity preflight (required before checkout, review, or status updates):",
    "```bash",
    `curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" "$PAPERCLIP_API_URL/api/agents/me"`,
    "```",
    `  Confirm the response id is ${expectedAgentId} and the response name is ${expectedAgentName}. If not, stop and report an identity mismatch.`,
    "GET example:",
    "```bash",
    `curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" "$PAPERCLIP_API_URL/api/agents/me"`,
    "```",
    "POST/PATCH example:",
    "```bash",
    `curl -s -X POST -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H 'Content-Type: application/json' -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -d '{...}' "$PAPERCLIP_API_URL/api/issues/{id}/checkout"`,
    "```",
    "Gemini local tooling constraint:",
    "Do not call structured tools like run_shell_command, activate_skill, generalist, get_internal_docs, list_files, or read_file for filesystem/API work.",
    "Use bash blocks with commands like cat, sed, rg, find, jq, and curl instead.",
    "",
    "",
  ].join("\n");
}

function normalizeModelId(value: string): string {
  return value.trim();
}

function uniqueModelIds(values: string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawValue of values) {
    const value = normalizeModelId(rawValue);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

function resolveFallbackModels(primaryModel: string, configuredFallbacks: string[]): string[] {
  const explicitFallbacks = uniqueModelIds(configuredFallbacks);
  if (explicitFallbacks.length > 0) return explicitFallbacks.filter((value) => value !== primaryModel);

  switch (primaryModel) {
    case DEFAULT_GEMINI_LOCAL_MODEL:
      return ["gemini-2.5-pro", "gemini-2.5-flash"];
    case "gemini-3.1-pro-preview":
      return ["gemini-2.5-pro", "gemini-2.5-flash"];
    case "gemini-3-flash-preview":
      return ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
    default:
      return [];
  }
}

function geminiSkillsHome(): string {
  return path.join(os.homedir(), ".gemini", "skills");
}

/**
 * Inject Paperclip skills directly into `~/.gemini/skills/` via symlinks.
 * This avoids needing GEMINI_CLI_HOME overrides, so the CLI naturally finds
 * both its auth credentials and the injected skills in the real home directory.
 */
async function ensureGeminiSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
): Promise<void> {
  const skillsEntries = await listPaperclipSkillEntries(__moduleDir);
  if (skillsEntries.length === 0) return;

  const skillsHome = geminiSkillsHome();
  try {
    await fs.mkdir(skillsHome, { recursive: true });
  } catch (err) {
    await onLog(
      "stderr",
      `[paperclip] Failed to prepare Gemini skills directory ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return;
  }
  const removedSkills = await removeMaintainerOnlySkillSymlinks(
    skillsHome,
    skillsEntries.map((entry) => entry.name),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed maintainer-only Gemini skill "${skillName}" from ${skillsHome}\n`,
    );
  }

  for (const entry of skillsEntries) {
    const target = path.join(skillsHome, entry.name);

    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Linked"} Gemini skill: ${entry.name}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to link Gemini skill "${entry.name}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, authToken } = ctx;

  const promptTemplate = asString(
    config.promptTemplate,
    "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work.",
  );
  const command = asString(config.command, "gemini");
  const model = normalizeModelId(asString(config.model, DEFAULT_GEMINI_LOCAL_MODEL));
  const configuredFallbackModels = asStringArray(config.fallbackModels).map(normalizeModelId).filter(Boolean);
  const fallbackModels = resolveFallbackModels(model, configuredFallbackModels);
  const sandbox = asBoolean(config.sandbox, false);
  const explicitApprovalMode = asString(config.approvalMode, "").trim().toLowerCase();
  const inferredApprovalMode = explicitApprovalMode
    || (asBoolean(config.yolo, false)
      ? "yolo"
      : asString(context.wakeSource, "").trim().toLowerCase() === "timer"
        ? "yolo"
        : "default");

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
      (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
    )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  await ensureGeminiSkillsInjected(onLog);

  const envConfig = parseObject(config.env);
  const normalizedEnvConfig = normalizeAdapterEnvBindings(config.env);
  const hasExplicitApiKey =
    resolveAdapterEnvString(envConfig.PAPERCLIP_API_KEY).trim().length > 0;
  const env: Record<string, string> = { ...buildPaperclipEnv(agent) };
  env.PAPERCLIP_RUN_ID = runId;
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  if (effectiveWorkspaceCwd) env.PAPERCLIP_WORKSPACE_CWD = effectiveWorkspaceCwd;
  if (workspaceSource) env.PAPERCLIP_WORKSPACE_SOURCE = workspaceSource;
  if (workspaceId) env.PAPERCLIP_WORKSPACE_ID = workspaceId;
  if (workspaceRepoUrl) env.PAPERCLIP_WORKSPACE_REPO_URL = workspaceRepoUrl;
  if (workspaceRepoRef) env.PAPERCLIP_WORKSPACE_REPO_REF = workspaceRepoRef;
  if (agentHome) env.AGENT_HOME = agentHome;
  env.PAPERCLIP_AGENT_NAME = agent.name;
  if (workspaceHints.length > 0) env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(workspaceHints);

  for (const [key, value] of Object.entries(normalizedEnvConfig)) {
    env[key] = value;
  }
  const paperclipApiKeyMode = resolvePaperclipApiKeyMode(config.paperclipApiKeyMode, "prefer_run_jwt");
  await applyPaperclipAuthPreference({
    env,
    authToken,
    hasExplicitApiKey,
    paperclipApiKeyMode,
    adapterLabel: "gemini_local",
    onLog,
  });
  const explicitPaperclipResumeKey = buildExplicitPaperclipResumeKey({
    env,
    paperclipApiKeyMode,
    hasExplicitApiKey,
  });
  await verifyPaperclipAgentIdentity({
    env,
    expectedAgentId: agent.id,
    expectedAgentName: agent.name,
    adapterLabel: "gemini_local",
    onLog,
  });
  const effectiveEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const billingType = resolveGeminiBillingType(effectiveEnv);
  const runtimeEnv = ensurePathInEnv(effectiveEnv);
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  const runtimeSessionResumeKey = asString(runtimeSessionParams.paperclipResumeKey, "");
  const canResumeSession =
    runtimeSessionId.length > 0 &&
    (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(cwd)) &&
    (!explicitPaperclipResumeKey || runtimeSessionResumeKey === explicitPaperclipResumeKey);
  const sessionId = canResumeSession ? runtimeSessionId : null;
  if (runtimeSessionId && !canResumeSession) {
    const resumeReason =
      explicitPaperclipResumeKey && runtimeSessionResumeKey !== explicitPaperclipResumeKey
        ? `saved explicit auth identity "${runtimeSessionResumeKey || "missing"}" does not match current explicit auth identity`
        : `saved cwd "${runtimeSessionCwd}" does not match "${cwd}"`;
    await onLog(
      "stderr",
      `[paperclip] Gemini session "${runtimeSessionId}" will not be resumed because ${resumeReason}.\n`,
    );
  }

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  let instructionsPrefix = "";
  if (instructionsFilePath) {
    try {
      const instructionsContents = await fs.readFile(instructionsFilePath, "utf8");
      instructionsPrefix =
        `${instructionsContents}\n\n` +
        `The above agent instructions were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}.\n\n`;
      await onLog(
        "stderr",
        `[paperclip] Loaded agent instructions file: ${instructionsFilePath}\n`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }
  const baseCommandNotes = (() => {
    const notes: string[] = ["Prompt is piped to Gemini via stdin to avoid yargs arg-parsing issues."];
    if (inferredApprovalMode === "default") {
      notes.push("Using Gemini default approval mode for manual/debuggable execution.");
    } else {
      notes.push(`Added --approval-mode ${inferredApprovalMode} for this run.`);
    }
    if (authToken && paperclipApiKeyMode !== "prefer_explicit") {
      notes.push("Per-run Paperclip JWT takes precedence over any explicit PAPERCLIP_API_KEY.");
    }
    if (!instructionsFilePath) return notes;
    if (instructionsPrefix.length > 0) {
      notes.push(
        `Loaded agent instructions from ${instructionsFilePath}`,
        `Prepended instructions + path directive to prompt (relative references from ${instructionsDir}).`,
      );
      return notes;
    }
    notes.push(
      `Configured instructionsFilePath ${instructionsFilePath}, but file could not be read; continuing without injected instructions.`,
    );
    return notes;
  })();

  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const renderedPrompt = renderTemplate(promptTemplate, templateData);
  const renderedBootstrapPrompt =
    !sessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const paperclipEnvNote = renderPaperclipEnvNote(env);
  const apiAccessNote = renderApiAccessNote(env);
  const prompt = joinPromptSections([
    instructionsPrefix,
    renderedBootstrapPrompt,
    sessionHandoffNote,
    paperclipEnvNote,
    apiAccessNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    instructionsChars: instructionsPrefix.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    sessionHandoffChars: sessionHandoffNote.length,
    runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  const buildArgs = (resumeSessionId: string | null, selectedModel: string) => {
    const args = ["--output-format", "stream-json"];
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (selectedModel && selectedModel !== DEFAULT_GEMINI_LOCAL_MODEL) args.push("--model", selectedModel);
    if (inferredApprovalMode && inferredApprovalMode !== "default") {
      args.push("--approval-mode", inferredApprovalMode);
    }
    if (sandbox) {
      args.push("--sandbox");
    } else {
      args.push("--sandbox=none");
    }
    if (extraArgs.length > 0) args.push(...extraArgs);
    return args;
  };

  const runAttempt = async (resumeSessionId: string | null, selectedModel: string, retryReason: string | null) => {
    const args = buildArgs(resumeSessionId, selectedModel);
    const commandNotes = [
      ...baseCommandNotes,
      `Gemini selected model for this attempt: ${selectedModel}`,
      `Gemini session mode for this attempt: ${resumeSessionId ? "resume" : "fresh"}`,
      ...(retryReason ? [`Retry reason: ${retryReason}`] : []),
    ];
    await onLog(
      "stderr",
      `[paperclip] Gemini attempt using model "${selectedModel}" (${resumeSessionId ? `resume ${resumeSessionId}` : "fresh session"}).\n`,
    );
    await onLog("stderr", `[paperclip-debug] gemini args: ${JSON.stringify(args)} (prompt via stdin, ${prompt.length} chars)\n`);
    if (onMeta) {
      await onMeta({
        adapterType: "gemini_local",
        command,
        cwd,
        commandNotes,
        commandArgs: [...args, `<prompt via stdin, ${prompt.length} chars>`],
        env: redactEnvForLogs(env),
        prompt,
        promptMetrics,
        context,
      });
    }

    const proc = await runChildProcess(runId, command, args, {
      cwd,
      env,
      timeoutSec,
      graceSec,
      onLog,
      stdin: prompt,
    });
    return {
      selectedModel,
      proc,
      parsed: parseGeminiJsonl(proc.stdout),
    };
  };

  const toResult = (
    attempt: {
      selectedModel: string;
      proc: {
        exitCode: number | null;
        signal: string | null;
        timedOut: boolean;
        stdout: string;
        stderr: string;
      };
      parsed: ReturnType<typeof parseGeminiJsonl>;
    },
    clearSessionOnMissingSession = false,
    isRetry = false,
    attemptedModels: string[] = [],
  ): AdapterExecutionResult => {
    const authMeta = detectGeminiAuthRequired({
      parsed: attempt.parsed.resultEvent,
      stdout: attempt.proc.stdout,
      stderr: attempt.proc.stderr,
    });

    if (attempt.proc.timedOut) {
      return {
        exitCode: attempt.proc.exitCode,
        signal: attempt.proc.signal,
        timedOut: true,
        errorMessage: `Timed out after ${timeoutSec}s`,
        errorCode: authMeta.requiresAuth ? "gemini_auth_required" : null,
        clearSession: clearSessionOnMissingSession,
      };
    }

    const clearSessionForTurnLimit = isGeminiTurnLimitResult(attempt.parsed.resultEvent, attempt.proc.exitCode);

    // On retry, don't fall back to old session ID — the old session was stale
    const canFallbackToRuntimeSession = !isRetry;
    const resolvedSessionId = attempt.parsed.sessionId
      ?? (canFallbackToRuntimeSession ? (runtimeSessionId ?? runtime.sessionId ?? null) : null);
    const resolvedSessionParams = resolvedSessionId
      ? ({
      sessionId: resolvedSessionId,
      cwd,
      ...(explicitPaperclipResumeKey ? { paperclipResumeKey: explicitPaperclipResumeKey } : {}),
      ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
        ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
      } as Record<string, unknown>)
      : null;
    const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
    const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
    const structuredFailure = attempt.parsed.resultEvent
      ? describeGeminiFailure(attempt.parsed.resultEvent)
      : null;
    const fallbackErrorMessage =
      parsedError ||
      structuredFailure ||
      stderrLine ||
      `Gemini exited with code ${attempt.proc.exitCode ?? -1}`;
    const resolvedModel = attempt.parsed.model || attempt.selectedModel || model;

    return {
      exitCode: attempt.proc.exitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      errorMessage: (attempt.proc.exitCode ?? 0) === 0 ? null : fallbackErrorMessage,
      errorCode: (attempt.proc.exitCode ?? 0) !== 0 && authMeta.requiresAuth ? "gemini_auth_required" : null,
      usage: attempt.parsed.usage,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider: "google",
      biller: "google",
      model: resolvedModel,
      billingType,
      costUsd: attempt.parsed.costUsd,
      errorMeta: attemptedModels.length > 1 ? { attemptedModels } : undefined,
      resultJson: attempt.parsed.resultEvent ?? {
        stdout: attempt.proc.stdout,
        stderr: attempt.proc.stderr,
      },
      summary: attempt.parsed.summary,
      question: attempt.parsed.question,
      clearSession: clearSessionForTurnLimit || Boolean(clearSessionOnMissingSession && !resolvedSessionId),
    };
  };

  const attemptedModels: string[] = [];
  let attemptedFreshAfterStaleSession = false;
  let finalAttempt = await runAttempt(sessionId, model, null);
  attemptedModels.push(model);

  if (
    sessionId &&
    !finalAttempt.proc.timedOut &&
    (finalAttempt.proc.exitCode ?? 0) !== 0 &&
    isGeminiUnknownSessionError(finalAttempt.proc.stdout, finalAttempt.proc.stderr)
  ) {
    await onLog(
      "stderr",
      `[paperclip] Gemini resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
    );
    attemptedFreshAfterStaleSession = true;
    finalAttempt = await runAttempt(null, model, `stale resume session "${sessionId}"`);
    attemptedModels.push(model);
  }

  const isCapacityFailure = (attempt: typeof finalAttempt) =>
    !attempt.proc.timedOut &&
    (attempt.proc.exitCode ?? 0) !== 0 &&
    detectGeminiCapacityExhausted({
      parsed: attempt.parsed.resultEvent,
      stdout: attempt.proc.stdout,
      stderr: attempt.proc.stderr,
    }).capacityExhausted;

  if (isCapacityFailure(finalAttempt) && fallbackModels.length > 0) {
    for (const fallbackModel of fallbackModels) {
      await onLog(
        "stderr",
        `[paperclip] Gemini model "${finalAttempt.selectedModel}" hit capacity limits; retrying with fallback model "${fallbackModel}" using a fresh session.\n`,
      );
      finalAttempt = await runAttempt(null, fallbackModel, `capacity exhaustion for "${finalAttempt.selectedModel}"`);
      attemptedModels.push(fallbackModel);
      if (!isCapacityFailure(finalAttempt)) break;
    }
  }

  return toResult(
    finalAttempt,
    attemptedFreshAfterStaleSession,
    attemptedModels.length > 1,
    attemptedModels,
  );
}
