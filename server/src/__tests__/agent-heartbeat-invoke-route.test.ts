import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  accessService: () => ({
    canUser: vi.fn(),
    hasPermission: vi.fn(),
  }),
  approvalService: () => ({}),
  budgetService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: vi.fn().mockResolvedValue(undefined),
  secretService: () => ({
    resolveAdapterConfigForRuntime: vi.fn(),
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

describe("agent heartbeat invoke route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000010",
      companyId: "00000000-0000-4000-8000-000000000001",
    });
    mockHeartbeatService.wakeup.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000099",
      agentId: "00000000-0000-4000-8000-000000000010",
      status: "queued",
    });
  });

  it("forwards wake context to the wakeup service", async () => {
    const res = await request(createApp())
      .post("/api/agents/00000000-0000-4000-8000-000000000010/heartbeat/invoke")
      .send({
        source: "on_demand",
        triggerDetail: "manual",
        reason: "restart issue",
        payload: {
          issueId: "issue-1",
          commentId: "comment-1",
        },
        idempotencyKey: "idem-1",
        forceFreshSession: true,
      });

    expect(res.status).toBe(202);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000010",
      expect.objectContaining({
        source: "on_demand",
        triggerDetail: "manual",
        reason: "restart issue",
        payload: {
          issueId: "issue-1",
          commentId: "comment-1",
        },
        idempotencyKey: "idem-1",
        contextSnapshot: expect.objectContaining({
          triggeredBy: "board",
          actorId: "user-1",
          forceFreshSession: true,
        }),
      }),
    );
  });

  it("validates wake payload shape", async () => {
    const res = await request(createApp())
      .post("/api/agents/00000000-0000-4000-8000-000000000010/heartbeat/invoke")
      .send({
        source: "not-a-real-source",
      });

    expect(res.status).toBe(400);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });
});
