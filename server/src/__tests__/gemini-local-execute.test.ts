import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execute } from "@paperclipai/adapter-gemini-local/server";

async function writeFakeGeminiCommand(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");

const capturePath = process.env.PAPERCLIP_TEST_CAPTURE_PATH;
const scenario = process.env.PAPERCLIP_TEST_SCENARIO || "success";
const argv = process.argv.slice(2);
const modelIndex = argv.indexOf("--model");
const selectedModel = modelIndex >= 0 ? argv[modelIndex + 1] : "auto";
const attempt = (() => {
  if (!capturePath || !fs.existsSync(capturePath)) return 1;
  try {
    const parsed = JSON.parse(fs.readFileSync(capturePath, "utf8"));
    return Array.isArray(parsed) ? parsed.length + 1 : 1;
  } catch {
    return 1;
  }
})();
const payload = {
  attempt,
  argv,
  selectedModel,
  stdinText: fs.readFileSync(0, "utf8"),
  paperclipEnvKeys: Object.keys(process.env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort(),
  paperclipApiKey: process.env.PAPERCLIP_API_KEY || null,
};
if (capturePath) {
  let existing = [];
  if (fs.existsSync(capturePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(capturePath, "utf8"));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {}
  }
  existing.push(payload);
  fs.writeFileSync(capturePath, JSON.stringify(existing), "utf8");
}

function emitSuccess(model) {
  console.log(JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: \`gemini-session-\${attempt}\`,
    model,
  }));
  console.log(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "output_text", text: "hello" }] },
  }));
  console.log(JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: \`gemini-session-\${attempt}\`,
    result: "ok",
  }));
}

function emitCapacityFailure(message) {
  console.log(JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: \`gemini-session-\${attempt}\`,
    model: selectedModel === "auto" ? "auto-gemini-3" : selectedModel,
  }));
  console.log(JSON.stringify({
    type: "result",
    subtype: "error",
    is_error: true,
    status: "RESOURCE_EXHAUSTED",
    error: message,
    errors: [{ message }],
  }));
  console.error(message);
  process.exit(1);
}

function emitGeneric429Failure() {
  console.log(JSON.stringify({
    type: "result",
    subtype: "error",
    is_error: true,
    status: "RATE_LIMIT_EXCEEDED",
    error: "HTTP 429 Too Many Requests",
  }));
  console.error("Attempt failed with status 429. Retrying with backoff...");
  process.exit(1);
}

if (scenario === "auto-capacity-then-success" && attempt === 1) {
  emitCapacityFailure("No capacity available for model gemini-3-flash-preview on the server");
} else if (scenario === "preview-capacity-then-success" && attempt === 1) {
  emitCapacityFailure("No capacity available for model gemini-3-flash-preview on the server");
} else if (scenario === "explicit-fallback-then-success" && attempt === 1) {
  emitCapacityFailure("MODEL_CAPACITY_EXHAUSTED for gemini-2.5-pro");
} else if (scenario === "generic-429") {
  emitGeneric429Failure();
} else {
  emitSuccess(selectedModel === "auto" ? "auto-gemini-3" : selectedModel);
}
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

type CapturePayload = {
  attempt: number;
  argv: string[];
  selectedModel: string;
  stdinText: string;
  paperclipEnvKeys: string[];
  paperclipApiKey: string | null;
};

describe("gemini execute", () => {
  it("passes prompt as final argument and injects paperclip env vars", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-execute-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    let invocationPrompt = "";
    try {
      const result = await execute({
        runId: "run-1",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Gemini Coder",
          adapterType: "gemini_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: commandPath,
          cwd: workspace,
          model: "gemini-2.5-pro",
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
          },
          promptTemplate: "Follow the paperclip heartbeat.",
        },
        context: {},
        authToken: "run-jwt-token",
        onLog: async () => {},
        onMeta: async (meta) => {
          invocationPrompt = meta.prompt ?? "";
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.errorMessage).toBeNull();

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      const capture = captures[0];
      expect(capture.argv).toContain("--output-format");
      expect(capture.argv).toContain("stream-json");
      expect(capture.argv).not.toContain("--approval-mode");
      expect(capture.argv).not.toContain("yolo");
      expect(capture.stdinText).toContain("Follow the paperclip heartbeat.");
      expect(capture.stdinText).toContain("Paperclip runtime note:");
      expect(capture.paperclipEnvKeys).toEqual(
        expect.arrayContaining([
          "PAPERCLIP_AGENT_ID",
          "PAPERCLIP_API_KEY",
          "PAPERCLIP_API_URL",
          "PAPERCLIP_COMPANY_ID",
          "PAPERCLIP_RUN_ID",
        ]),
      );
      expect(capture.paperclipApiKey).toBe("run-jwt-token");
      expect(invocationPrompt).toContain("Paperclip runtime note:");
      expect(invocationPrompt).toContain("PAPERCLIP_API_URL");
      expect(invocationPrompt).toContain("Paperclip API access note:");
      expect(invocationPrompt).toContain("Identity preflight");
      expect(invocationPrompt).toContain("run_shell_command");
      expect(result.question).toBeNull();
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("defaults to --approval-mode yolo for timer wakes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-yolo-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      await execute({
        runId: "run-yolo",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          env: { PAPERCLIP_TEST_CAPTURE_PATH: capturePath },
        },
        context: { wakeSource: "timer" },
        authToken: "t",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      const capture = captures[0];
      expect(capture.argv).toContain("--approval-mode");
      expect(capture.argv).toContain("yolo");
      expect(capture.argv).not.toContain("--policy");
      expect(capture.argv).not.toContain("--allow-all");
      expect(capture.argv).not.toContain("--allow-read");
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("prefers the per-run JWT over an explicit PAPERCLIP_API_KEY by default", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-auth-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      await execute({
        runId: "run-auth-precedence",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
            PAPERCLIP_API_KEY: "explicit-agent-key",
          },
        },
        context: { wakeSource: "timer" },
        authToken: "run-jwt-token",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      const capture = captures[0];
      expect(capture.paperclipApiKey).toBe("run-jwt-token");
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back from auto to stable models on capacity exhaustion", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-capacity-auto-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      const result = await execute({
        runId: "run-auto-fallback",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
            PAPERCLIP_TEST_SCENARIO: "auto-capacity-then-success",
          },
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      expect(captures.map((entry) => entry.selectedModel)).toEqual(["auto", "gemini-2.5-pro"]);
      expect(result.exitCode).toBe(0);
      expect(result.model).toBe("gemini-2.5-pro");
      expect(result.errorMeta).toEqual({ attemptedModels: ["auto", "gemini-2.5-pro"] });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back from preview flash to stable flash on capacity exhaustion", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-capacity-preview-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      const result = await execute({
        runId: "run-preview-fallback",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          model: "gemini-3-flash-preview",
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
            PAPERCLIP_TEST_SCENARIO: "preview-capacity-then-success",
          },
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      expect(captures.map((entry) => entry.selectedModel)).toEqual(["gemini-3-flash-preview", "gemini-2.5-flash"]);
      expect(result.exitCode).toBe(0);
      expect(result.model).toBe("gemini-2.5-flash");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses explicit fallbackModels for pinned stable models on capacity exhaustion", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-capacity-explicit-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      const result = await execute({
        runId: "run-explicit-fallback",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          model: "gemini-2.5-pro",
          fallbackModels: ["gemini-2.5-flash", "gemini-2.5-flash-lite"],
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
            PAPERCLIP_TEST_SCENARIO: "explicit-fallback-then-success",
          },
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      expect(captures.map((entry) => entry.selectedModel)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash"]);
      expect(result.exitCode).toBe(0);
      expect(result.model).toBe("gemini-2.5-flash");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not fall back on generic 429 failures without capacity markers", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gemini-generic-429-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "gemini");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await writeFakeGeminiCommand(commandPath);

    const previousHome = process.env.HOME;
    process.env.HOME = root;

    try {
      const result = await execute({
        runId: "run-generic-429",
        agent: { id: "a1", companyId: "c1", name: "G", adapterType: "gemini_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cwd: workspace,
          model: "auto",
          env: {
            PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
            PAPERCLIP_TEST_SCENARIO: "generic-429",
          },
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });

      const captures = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload[];
      expect(captures).toHaveLength(1);
      expect(result.exitCode).toBe(1);
      expect(result.errorMessage).toContain("HTTP 429 Too Many Requests");
      expect(result.errorMeta).toBeUndefined();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
