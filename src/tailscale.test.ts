import { describe, expect, it } from "vitest";
import type { VercelDriverConfig } from "./config.js";
import { buildTailscaleLaunch } from "./tailscale.js";

const config: VercelDriverConfig = {
  token: "vercel-test-token-value",
  teamId: "team-test-value",
  projectId: "project-test-value",
  image: "vercel/sandbox/universal",
  vcpus: 2,
  region: null,
  runLimitMs: 60 * 60 * 1000,
  joinTailscale: true,
  tailscaleAuthKey: "tailscale-ephemeral-test-key",
  tailscaleTags: ["tag:paperclip", "tag:agent"],
  tailscaleHostname: null,
};

describe("buildTailscaleLaunch", () => {
  it("uses an ephemeral tagged join and keeps the auth key out of the script", () => {
    const launch = buildTailscaleLaunch({ config, sandboxName: "paperclip-abc" });
    expect(launch.script).toContain("--ephemeral");
    expect(launch.script).toContain("--advertise-tags='tag:paperclip,tag:agent'");
    expect(launch.script).toContain("tailscale.com/install.sh");
    expect(launch.script).not.toContain(config.tailscaleAuthKey);
    expect(launch.env).toEqual({ TS_AUTHKEY: config.tailscaleAuthKey });
  });
});
