import { describe, expect, it } from "vitest";
import { redactError, redactSecrets } from "./redact.js";

describe("redactSecrets", () => {
  it("removes known secret values from errors", () => {
    const token = "vercel-test-token-value";
    const error = redactError(new Error(`request failed for ${token} and team-test-value`), [token, "team-test-value"]);
    expect(error.message).toBe("request failed for [redacted] and [redacted]");
    expect(error.message).not.toContain(token);
    expect(redactSecrets("short ok", ["no"])).toBe("short ok");
  });
});
