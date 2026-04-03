---
title: Gemini Local
summary: Gemini CLI local adapter setup and configuration
---

The `gemini_local` adapter runs Google's Gemini CLI locally. It supports session persistence with `--resume`, skills injection, and structured `stream-json` output parsing.

## Prerequisites

- Gemini CLI installed (`gemini` command available)
- `GEMINI_API_KEY` or `GOOGLE_API_KEY` set, or local Gemini CLI auth configured

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | Yes | Working directory for the agent process (absolute path; created automatically if missing when permissions allow) |
| `model` | string | No | Gemini model to use. Defaults to `auto`. |
| `fallbackModels` | string[] | No | Ordered fallback model ids used when Gemini returns a capacity exhaustion error. |
| `approvalMode` | string | No | Gemini approval mode. Defaults to `yolo` for timer wakes and Gemini's default approval mode for manual/on-demand runs. |
| `yolo` | boolean | No | Legacy shorthand for `approvalMode: yolo`. |
| `promptTemplate` | string | No | Prompt used for all runs |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt |
| `paperclipApiKeyMode` | string | No | `prefer_run_jwt` (default when a run JWT exists) or `prefer_explicit` for legacy override behavior. |
| `env` | object | No | Environment variables (supports secret refs) |
| `timeoutSec` | number | No | Process timeout (0 = no timeout) |
| `graceSec` | number | No | Grace period before force-kill |

## Session Persistence

The adapter persists Gemini session IDs between heartbeats. On the next wake, it resumes the existing conversation with `--resume` so the agent retains context.

Session resume is cwd-aware: if the working directory changed since the last run, a fresh session starts instead.

Gemini sessions are project-scoped. When Paperclip upgrades a run from a fallback workspace into a project workspace, the adapter now starts a fresh Gemini session instead of attempting to resume the old fallback session in the new project.

If resume fails with an unknown session error, the adapter automatically retries with a fresh session.

For local adapters, Paperclip's per-run JWT is preferred over any explicit `PAPERCLIP_API_KEY` by default so the Gemini run acts as the correct agent identity.

Before each run, the adapter performs `GET /api/agents/me` and fails fast if the authenticated identity does not match the intended agent.

## Capacity Fallbacks

Gemini preview and auto-routed models can intermittently return capacity errors such as:

- HTTP `429`
- `RESOURCE_EXHAUSTED`
- `MODEL_CAPACITY_EXHAUSTED`
- `No capacity available for model ...`

When that happens, the adapter keeps the stale-session logic unchanged and separately retries with a fresh session on fallback models.

- If `fallbackModels` is configured, the adapter retries those models in order.
- If `fallbackModels` is omitted and `model: auto`, Paperclip falls back to `gemini-2.5-pro`, then `gemini-2.5-flash`.
- If `fallbackModels` is omitted and the primary model is a preview model, Paperclip falls back to stable equivalents:
  - `gemini-3.1-pro-preview` -> `gemini-2.5-pro`, then `gemini-2.5-flash`
  - `gemini-3-flash-preview` -> `gemini-2.5-flash`, then `gemini-2.5-flash-lite`
- Pinned stable models do not get implicit fallback unless you configure `fallbackModels`.

Each attempt logs the selected model in adapter metadata so capacity retries are diagnosable from Paperclip run logs.

## Skills Injection

The adapter symlinks Paperclip skills into the Gemini global skills directory (`~/.gemini/skills`). Existing user skills are not overwritten.

## Environment Test

Use the "Test Environment" button in the UI to validate the adapter config. It checks:

- Gemini CLI is installed and accessible
- Working directory is absolute and available (auto-created if missing and permitted)
- API key/auth hints (`GEMINI_API_KEY` or `GOOGLE_API_KEY`)
- A live hello probe (`gemini --output-format json "Respond with hello."`) to verify CLI readiness
