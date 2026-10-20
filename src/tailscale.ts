import { shellQuote } from "./command.js";
import type { VercelDriverConfig } from "./config.js";

export interface TailscaleLaunch {
  script: string;
  env: Record<string, string>;
}

const AUTH_ENV = "TS_AUTHKEY";

/**
 * Install Tailscale if needed and join with an ephemeral, tagged auth key.
 * The key is passed only through the command environment (`TS_AUTHKEY`), which
 * `tailscale up --auth-key` reads. It is not embedded in the script.
 *
 * This uses kernel networking (`tailscaled` plus `tailscale up`). Userspace
 * networking is intentionally not used: it does not give processes a normal
 * route to the tailnet. Whether Vercel Sandbox exposes `/dev/net/tun` was not
 * verified against a live microVM.
 */
export function buildTailscaleLaunch(input: {
  config: VercelDriverConfig;
  sandboxName: string;
}): TailscaleLaunch {
  const key = input.config.tailscaleAuthKey;
  if (!key) {
    throw new Error("joinTailscale requires tailscaleAuthKey.");
  }
  if (input.config.tailscaleTags.length === 0) {
    throw new Error("joinTailscale requires at least one Tailscale tag.");
  }
  const hostname = sanitizeHostname(input.config.tailscaleHostname ?? `paperclip-${input.sandboxName}`);
  const tags = input.config.tailscaleTags.join(",");
  const script = [
    "set -eu",
    "if ! command -v tailscale >/dev/null 2>&1; then",
    "  sudo bash -c 'curl -fsSL https://tailscale.com/install.sh | sh'",
    "fi",
    "if [ ! -S /var/run/tailscale/tailscaled.sock ]; then",
    "  sudo mkdir -p /var/lib/tailscale /var/run/tailscale",
    "  sudo tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >/tmp/paperclip-tailscaled.log 2>&1 &",
    "  for _try in 1 2 3 4 5 6 7 8 9 10; do",
    "    if [ -S /var/run/tailscale/tailscaled.sock ]; then break; fi",
    "    sleep 0.5",
    "  done",
    "fi",
    `sudo --preserve-env=${AUTH_ENV} tailscale up --auth-key="$${AUTH_ENV}" --ephemeral --hostname=${shellQuote(hostname)} --advertise-tags=${shellQuote(tags)} --accept-dns=true --reset`,
  ].join("\n");
  return {
    script,
    env: { [AUTH_ENV]: key },
  };
}

export function sanitizeHostname(value: string): string {
  const hostname = value.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const trimmed = hostname.slice(0, 63).replace(/-$/g, "");
  return trimmed.length > 0 ? trimmed : "paperclip";
}
