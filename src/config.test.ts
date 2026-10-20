import { describe, expect, it } from "vitest";
import { parseDriverConfig } from "./config.js";
import { MAX_RUN_LIMIT_MS } from "./constants.js";

describe("parseDriverConfig", () => {
  it("defaults the run limit to 60 minutes and warns about Hobby", () => {
    const parsed = parseDriverConfig({ token: "secret-id", teamId: "team", projectId: "project" });
    expect(parsed.ok).toBe(true);
    expect(parsed.config?.runLimitMs).toBe(MAX_RUN_LIMIT_MS);
    expect(parsed.warnings.join(" ")).toMatch(/45 minutes/);
  });

  it("rejects reuse and an invalid cpu count", () => {
    const parsed = parseDriverConfig({
      token: "secret-id",
      teamId: "team",
      projectId: "project",
      reuseLease: true,
      vcpus: 3,
      runLimitMs: 5 * 60 * 1000,
    });
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/reuseLease/);
    expect(parsed.errors.join(" ")).toMatch(/vcpus/);
  });
});
