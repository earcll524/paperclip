import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  accessService: () => ({
    canUser: vi.fn(),
    hasPermission: vi.fn(),
  }),
  approvalService: () => ({}),
  budgetService: () => ({}),
  heartbeatService: () => ({}),
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => ({
    normalizeAdapterConfigForPersistence: vi.fn(async (_companyId, config) => config),
    resolveAdapterConfigForRuntime: vi.fn(async (_companyId, config) => ({ config })),
  }),
  workspaceOperationService: () => ({}),
}));

function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "user-1",
      companyIds: ["00000000-0000-4000-8000-000000000001"],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", agentRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("operator-mode adapter validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000010",
      companyId: "00000000-0000-4000-8000-000000000001",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
    });
    mockAgentService.update.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000010",
      companyId: "00000000-0000-4000-8000-000000000001",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { paperclipMode: "operator" },
    });
  });

  it("rejects gemini_local for operator-mode agents", async () => {
    const res = await request(createApp())
      .patch("/api/agents/00000000-0000-4000-8000-000000000010")
      .send({
        adapterType: "gemini_local",
        adapterConfig: {},
        runtimeConfig: { paperclipMode: "operator" },
      });

    expect(res.status).toBe(422);
    expect(String(res.body.error || "")).toContain("Operator-mode agents cannot use gemini_local");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("allows codex_local for operator-mode agents", async () => {
    const res = await request(createApp())
      .patch("/api/agents/00000000-0000-4000-8000-000000000010")
      .send({
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { paperclipMode: "operator" },
      });

    expect(res.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledTimes(1);
  });
});
