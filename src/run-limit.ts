import { MAX_RUN_LIMIT_MS, MIN_RUN_LIMIT_MS } from "./constants.js";

export interface RunClock {
  startedAt: number;
  runLimitMs: number;
}

export function resolveSessionDurationMs(input: {
  runLimitMs: number;
  requestedExpiresAt?: string | null;
  now: number;
}): number {
  let duration = Math.min(input.runLimitMs, MAX_RUN_LIMIT_MS);
  if (input.requestedExpiresAt) {
    const requested = Date.parse(input.requestedExpiresAt);
    if (!Number.isFinite(requested)) {
      throw new Error("requestedExpiresAt is not a valid timestamp.");
    }
    const remaining = requested - input.now;
    if (remaining < MIN_RUN_LIMIT_MS) {
      throw new Error("requestedExpiresAt does not leave enough time to start a Vercel sandbox.");
    }
    duration = Math.min(duration, remaining);
  }
  return Math.trunc(duration);
}

export function readRunClock(
  metadata: Record<string, unknown> | null | undefined,
  fallback: RunClock | null,
): RunClock | null {
  const startedAt = typeof metadata?.startedAt === "string" ? Date.parse(metadata.startedAt) : Number.NaN;
  const runLimitMs = typeof metadata?.runLimitMs === "number" ? metadata.runLimitMs : fallback?.runLimitMs;
  if (Number.isFinite(startedAt) && typeof runLimitMs === "number") {
    return { startedAt, runLimitMs: Math.min(runLimitMs, MAX_RUN_LIMIT_MS) };
  }
  return fallback;
}

export function remainingRunMs(clock: RunClock, now: number): number {
  return clock.startedAt + clock.runLimitMs - now;
}

export function formatRunLimit(runLimitMs: number): string {
  const minutes = Math.max(1, Math.round(runLimitMs / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function runLimitExceededMessage(input: { sandboxId: string; runLimitMs: number }): string {
  const limit = formatRunLimit(input.runLimitMs);
  return [
    `Vercel sandbox run exceeded its hard limit of ${limit} (maximum 60 minutes per run; sandbox ${input.sandboxId}).`,
    "Split this task into smaller tasks or send it to another run target.",
    "The sandbox was stopped.",
  ].join(" ");
}
