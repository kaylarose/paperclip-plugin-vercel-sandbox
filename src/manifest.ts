import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { DEFAULT_IMAGE, DEFAULT_RUN_LIMIT_MS, DEFAULT_VCPUS, DRIVER_KEY, MAX_RUN_LIMIT_MS, MAX_VCPUS, MIN_RUN_LIMIT_MS, PLUGIN_ID, PLUGIN_VERSION } from "./constants.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Vercel Sandbox Provider",
  description:
    "Sandbox provider plugin that provisions Vercel Sandbox Firecracker microVMs as Paperclip execution environments.",
  author: "paperclip-plugin-vercel-sandbox",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: DRIVER_KEY,
      kind: "sandbox_provider",
      displayName: "Vercel Sandbox",
      description:
        "Provisions an ephemeral Vercel Sandbox microVM for each run. The sandbox is stopped on success, failure, cancel, and the 60-minute hard limit.",
      defaultAcquireTimeoutMs: 180_000,
      sandboxCapabilities: {
        nativeSyncIn: true,
        nativeSyncOut: true,
      },
      configSchema: {
        type: "object",
        properties: {
          token: {
            type: "string",
            format: "secret-ref",
            description:
              "Vercel access token or VERCEL_OIDC_TOKEN. Paste a token or an existing Paperclip secret reference. Saved environments store pasted values as company secrets. Required with teamId and projectId. The plugin worker does not inherit host environment variables.",
          },
          teamId: {
            type: "string",
            format: "secret-ref",
            description: "Vercel team id. Paste the id or a Paperclip secret reference. Required.",
          },
          projectId: {
            type: "string",
            format: "secret-ref",
            description: "Vercel project id that owns the sandboxes. Paste the id or a Paperclip secret reference. Required.",
          },
          image: {
            type: "string",
            description:
              "Vercel Container Registry image. Defaults to vercel/sandbox/universal, which includes Node.js, bash, and tar.",
            default: DEFAULT_IMAGE,
          },
          vcpus: {
            type: "integer",
            minimum: 1,
            maximum: MAX_VCPUS,
            description:
              "vCPU count. Use 1 or an even number. Each vCPU includes 2 GB of memory. Plan caps: Hobby 4, Pro 8, Enterprise 32.",
            default: DEFAULT_VCPUS,
          },
          region: {
            type: "string",
            description:
              "Optional Vercel region, for example iad1, sfo1, or fra1. Omit to use the project default or iad1.",
          },
          runLimitMs: {
            type: "number",
            minimum: MIN_RUN_LIMIT_MS,
            maximum: MAX_RUN_LIMIT_MS,
            description:
              "Hard wall-clock limit for one run, in milliseconds. Default and maximum are 3600000 (60 minutes). Lower values are allowed. When the limit is reached the sandbox is stopped.",
            default: DEFAULT_RUN_LIMIT_MS,
          },
          timeoutMs: {
            type: "number",
            minimum: MIN_RUN_LIMIT_MS,
            maximum: MAX_RUN_LIMIT_MS,
            description:
              "Alias of runLimitMs used by Paperclip as the plugin RPC budget. If both are set, runLimitMs wins. Cannot exceed 60 minutes.",
            default: DEFAULT_RUN_LIMIT_MS,
          },
          joinTailscale: {
            type: "boolean",
            description:
              "When true, install Tailscale inside the sandbox and join with an ephemeral tagged auth key. Paperclip API callbacks do not need this; they use the host callback bridge. Leave false unless the agent must reach other tailnet addresses.",
            default: false,
          },
          tailscaleAuthKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Ephemeral, tagged Tailscale auth key. Paste a key or a Paperclip secret reference. Required when joinTailscale is true. The key is passed only as a command environment variable.",
          },
          tailscaleTags: {
            type: "string",
            description:
              "Comma-separated Tailscale tags, for example tag:paperclip. Required when joinTailscale is true. The auth key's ACL must allow these tags.",
          },
          tailscaleHostname: {
            type: "string",
            description: "Optional Tailscale hostname. Defaults to a name derived from the sandbox id.",
          },
        },
      },
    },
  ],
};

export default manifest;
