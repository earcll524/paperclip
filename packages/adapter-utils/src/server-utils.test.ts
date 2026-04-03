import { describe, expect, it } from "vitest";
import {
  buildExplicitPaperclipResumeKey,
  normalizeAdapterEnvBindings,
  resolveAdapterEnvString,
} from "./server-utils.js";

describe("normalizeAdapterEnvBindings", () => {
  it("keeps legacy plain-string env bindings", () => {
    expect(
      normalizeAdapterEnvBindings({
        PAPERCLIP_API_KEY: "pcp_plain",
        CODEX_HOME: "/tmp/codex-home",
      }),
    ).toEqual({
      PAPERCLIP_API_KEY: "pcp_plain",
      CODEX_HOME: "/tmp/codex-home",
    });
  });

  it("unwraps structured plain bindings", () => {
    expect(
      normalizeAdapterEnvBindings({
        PAPERCLIP_API_KEY: { type: "plain", value: "pcp_structured" },
        CODEX_HOME: { type: "plain", value: "/tmp/codex-home" },
      }),
    ).toEqual({
      PAPERCLIP_API_KEY: "pcp_structured",
      CODEX_HOME: "/tmp/codex-home",
    });
  });

  it("drops unsupported binding shapes", () => {
    expect(
      normalizeAdapterEnvBindings({
        PAPERCLIP_API_KEY: { type: "secret_ref", secretId: "123" },
        BROKEN: { type: "plain", value: 42 },
        OK: "value",
      }),
    ).toEqual({
      OK: "value",
    });
  });
});

describe("resolveAdapterEnvString", () => {
  it("returns a string for supported plain bindings", () => {
    expect(resolveAdapterEnvString("hello")).toBe("hello");
    expect(resolveAdapterEnvString({ type: "plain", value: "world" })).toBe("world");
  });

  it("returns an empty string for unsupported or missing bindings", () => {
    expect(resolveAdapterEnvString(null)).toBe("");
    expect(resolveAdapterEnvString({ type: "secret_ref", secretId: "123" })).toBe("");
    expect(resolveAdapterEnvString({ type: "plain", value: 42 })).toBe("");
  });
});

describe("buildExplicitPaperclipResumeKey", () => {
  it("returns a stable key for explicit Paperclip auth mode", () => {
    const keyA = buildExplicitPaperclipResumeKey({
      env: {
        PAPERCLIP_API_KEY: "pcp_123",
        PAPERCLIP_AGENT_ID: "agent-1",
        PAPERCLIP_COMPANY_ID: "company-1",
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      },
      paperclipApiKeyMode: "prefer_explicit",
      hasExplicitApiKey: true,
    });
    const keyB = buildExplicitPaperclipResumeKey({
      env: {
        PAPERCLIP_API_KEY: "pcp_123",
        PAPERCLIP_AGENT_ID: "agent-1",
        PAPERCLIP_COMPANY_ID: "company-1",
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      },
      paperclipApiKeyMode: "prefer_explicit",
      hasExplicitApiKey: true,
    });

    expect(keyA).toBeTruthy();
    expect(keyA).toBe(keyB);
  });

  it("returns null when explicit auth mode is not active", () => {
    expect(
      buildExplicitPaperclipResumeKey({
        env: {
          PAPERCLIP_API_KEY: "pcp_123",
          PAPERCLIP_AGENT_ID: "agent-1",
          PAPERCLIP_COMPANY_ID: "company-1",
          PAPERCLIP_API_URL: "http://127.0.0.1:3100",
        },
        paperclipApiKeyMode: "prefer_run_jwt",
        hasExplicitApiKey: true,
      }),
    ).toBeNull();
  });
});
