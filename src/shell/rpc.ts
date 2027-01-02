import { Rpc } from "@opencode/plugin/rpc";

const statusSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    agent: { type: "string" },
    preset: { type: "string" },
    planner: { type: "string" },
    executor: { type: "string" },
    sameModel: { type: "boolean" },
    phase: { type: "string", enum: ["planner", "executor", "planner_review"] },
    executorSteps: { type: "number" },
    consecutiveFailures: { type: "number" },
    handoffCount: { type: "number" },
    maxConsecutiveFailures: { type: "number" },
    reviewIntervalSteps: { type: "number" },
    pendingSwitch: { type: "boolean" },
    scopedToSession: { type: "boolean" },
    sessionCostWarnUsd: { type: "number" },
    lastReviewReason: { type: "string" },
    presets: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          planner: { type: "string" },
          executor: { type: "string" },
          reviewIntervalSteps: { type: "number" },
        },
        required: ["name", "description", "planner", "executor"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "sessionID",
    "agent",
    "preset",
    "planner",
    "executor",
    "sameModel",
    "phase",
    "executorSteps",
    "consecutiveFailures",
    "handoffCount",
    "maxConsecutiveFailures",
    "reviewIntervalSteps",
    "presets",
  ],
  additionalProperties: false,
} as const;

export const ORCHESTRATOR_RPC = Rpc.define({
  id: "orchestrator",
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: statusSchema,
    },
    setPreset: {
      input: {
        type: "object",
        properties: {
          preset: { type: "string" },
          sessionID: { type: "string" },
          scope: { type: "string", enum: ["global", "session"] },
        },
        required: ["preset"],
        additionalProperties: false,
      },
      output: statusSchema,
    },
    setRoles: {
      input: {
        type: "object",
        properties: {
          planner: { type: "string" },
          executor: { type: "string" },
          clear: { type: "boolean" },
          sessionID: { type: "string" },
          scope: { type: "string", enum: ["global", "session"] },
        },
        additionalProperties: false,
      },
      output: statusSchema,
    },
  },
  events: {
    changed: {
      schema: statusSchema,
    },
  },
});
