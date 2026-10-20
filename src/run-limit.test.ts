import { describe, expect, it } from "vitest";
import { MAX_RUN_LIMIT_MS } from "./constants.js";
import { resolveSessionDurationMs, runLimitExceededMessage } from "./run-limit.js";

describe("run limit", () => {
  it("caps a later requested expiry at 60 minutes and honors an earlier one", () => {
    const now = 1_000_000;
    expect(resolveSessionDurationMs({
      runLimitMs: MAX_RUN_LIMIT_MS,
      requestedExpiresAt: new Date(now + 2 * MAX_RUN_LIMIT_MS).toISOString(),
      now,
    })).toBe(MAX_RUN_LIMIT_MS);
    expect(resolveSessionDurationMs({
      runLimitMs: MAX_RUN_LIMIT_MS,
      requestedExpiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
      now,
    })).toBe(10 * 60 * 1000);
  });

  it("tells the operator to split the task", () => {
    const message = runLimitExceededMessage({ sandboxId: "paperclip-abc", runLimitMs: MAX_RUN_LIMIT_MS });
    expect(message).toMatch(/60 minutes/);
    expect(message).toMatch(/Split this task into smaller tasks or send it to another run target/);
    expect(message).toMatch(/paperclip-abc/);
    expect(message).toMatch(/stopped/);
  });
});
