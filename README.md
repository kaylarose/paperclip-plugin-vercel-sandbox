# Vercel Sandbox provider for Paperclip

Paperclip sandbox-provider plugin that runs one agent task in a [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) Firecracker microVM (`@vercel/sandbox`). It implements the same `sandbox_provider` environment-driver contract as `@paperclipai/plugin-e2b` and `@paperclipai/plugin-daytona` in Paperclip `2026.1012.0`.

The plugin does not modify Paperclip. Paperclip loads it through the plugin manager, copies the workspace in, runs the normal Claude Code or Codex adapter, and copies results back. Swap or remove it by changing the environment the agent uses. Steps are under [Swap or remove](#swap-or-remove).

## Install

The Paperclip host needs Node.js `>=24.11.0`, the same engine Paperclip `2026.1012.0` requires. Enable **Settings → Experimental → Enable Environments** before creating a sandbox environment.

Build this package on the machine that runs Paperclip, then install it from that directory:

```sh
npm ci
npm run build
paperclipai plugin install /absolute/path/to/paperclip-plugin-vercel-sandbox
```

`paperclipai plugin install` treats a filesystem path as a local plugin and reads `paperclipPlugin.manifest` (`dist/manifest.js`) and `paperclipPlugin.worker` (`dist/worker.js`). This package is not published to npm yet, so use the local path. After a local install, Paperclip watches `dist/`; run `npm run build` again when the source changes.

Confirm the worker is up:

```sh
paperclipai plugin health paperclip.vercel-sandbox-provider
```

Create the environment in **Settings → Instance settings → Environments**. Choose a sandbox environment and the provider **Vercel Sandbox** (provider key `vercel`).

## Configuration

| Field | Required | Default | Notes |
| --- | --- | --- | --- |
| `token` | yes | | Vercel access token, or a `VERCEL_OIDC_TOKEN` value. Secret reference. |
| `teamId` | yes | | Vercel team id. Secret reference. |
| `projectId` | yes | | Vercel project id that owns the sandboxes. Secret reference. |
| `image` | no | `vercel/sandbox/universal` | Container image. The default image includes Node.js, bash, and tar. |
| `vcpus` | no | `2` | `1`, or an even integer from 2 to 32. Each vCPU includes 2 GB of memory. Plan caps: Hobby 4, Pro 8, Enterprise 32. |
| `region` | no | project default (`iad1` when unset) | Examples: `iad1`, `sfo1`, `fra1`. An unknown id is accepted by the schema and fails at create if Vercel rejects it. |
| `runLimitMs` | no | `3600000` | Hard wall-clock limit for one run. Maximum is 60 minutes. Lower values are allowed. |
| `timeoutMs` | no | same as `runLimitMs` | Alias Paperclip reads as the plugin RPC budget. If both are set, `runLimitMs` wins, and the saved config sets `timeoutMs` to that same value. |
| `joinTailscale` | no | `false` | Install Tailscale inside the sandbox and join with an ephemeral tagged auth key. Leave this off unless the agent must reach some other tailnet address. Paperclip API callbacks do not need it. |
| `tailscaleAuthKey` | when joining | | Ephemeral, tagged Tailscale auth key. Secret reference. |
| `tailscaleTags` | when joining | | Comma-separated tags, for example `tag:paperclip`. The auth key ACL must allow them. |
| `tailscaleHostname` | no | derived from the sandbox id | Hostname passed to `tailscale up`. |

`reuseLease` is rejected. Every run gets a new sandbox with `persistent: false`, and the sandbox is stopped when the run ends.

On a Hobby plan, set `runLimitMs` to `2700000` (45 minutes) or less. Vercel caps a Hobby session at 45 minutes. This plugin still defaults to 60 minutes and warns when the configured limit is above 45 minutes, because it cannot see the team plan.

## Secrets

Store these as Paperclip company secrets and select them on the environment. The names below are the values to create. Do not put the values in this repo, in `.env`, or in plugin logs.

| Secret | Config field | Purpose |
| --- | --- | --- |
| Vercel access token | `token` | `Credentials.token` for `@vercel/sandbox` |
| Vercel team id | `teamId` | Team that owns the project |
| Vercel project id | `projectId` | Project that owns the sandboxes |
| Tailscale auth key | `tailscaleAuthKey` | Only when `joinTailscale` is true |

`token` accepts either a Vercel access token or an OIDC token string. The SDK treats both as `Credentials.token` together with `teamId` and `projectId`. Automatic OIDC from a `VERCEL_OIDC_TOKEN` environment variable is not used. In Paperclip `2026.1012.0` the plugin worker is not started with the host environment, so that variable is not present, and this plugin does not refresh a short-lived OIDC token. Use a Vercel access token on a long-running Paperclip host. A live OIDC exchange was not tested.

Agent credentials are not plugin configuration. Paperclip resolves `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and the GitHub token, through its own secret mechanism and passes them on the execute call. This plugin forwards only that command environment into the sandbox. It does not copy `process.env` from the plugin worker. Those values are redacted from logs, thrown errors, and command output.

CI runs `npm run secrets-check`, a grep that fails the build on private keys and common token shapes. `.gitignore` ignores `.env` and `.env.*` except `.env.example`.

## The 60-minute limit

A run longer than an hour is a signal to split the task or send it to another run target. The default and the maximum are both 60 minutes. Configuration may lower the limit. Configuration may not raise it.

The limit is the sandbox session timeout passed to `Sandbox.create`, and it is the clock this plugin enforces before and during commands. When the clock runs out, the plugin stops the sandbox and returns a timed-out result whose stderr says the run exceeded its hard limit, names the sandbox id, and says to split the task or send it to another run target. A command with its own shorter timeout stays inside the sandbox so later steps can still run.

The same session timeout is what Vercel uses to stop the microVM if this process crashes mid-run. `persistent: false` means that stop discards the filesystem. There is no snapshot to resume.

## Callbacks and Tailscale

Paperclip `2026.1012.0` does not send the agent at the public or Tailscale URL of the Paperclip API. `packages/adapter-utils/src/sandbox-callback-bridge.ts` rewrites the in-sandbox `PAPERCLIP_API_URL` to `http://127.0.0.1:<port>` and replaces `PAPERCLIP_API_KEY` with a short-lived bridge token. The real agent token stays on the host. The host forwards each bridged request to the local listen address (`PAPERCLIP_LISTEN_HOST` / `PAPERCLIP_LISTEN_PORT`).

Two transports exist in that version:

- `http2_v1`, the preferred duplex stream. A provider opts in with the `duplexCommandStream` capability. This plugin does not.
- `queue_v1`, a file queue the host drives with `sh -c`, file reads, and file writes. This is the transport E2B uses in `2026.1012.0`, and it is the transport this plugin gets.

`queue_v1` is why a private Tailscale HTTPS URL does not have to be reachable from the microVM for Paperclip API callbacks. The sandbox talks to the bridge on its own loopback, and the Paperclip host, which is already on the tailnet, talks to itself.

### Why a callback can fail in about 10 seconds

The `409` / `Sandbox callback bridge process request <id>.json timed out after 10000ms` error is Paperclip's deadline, not this plugin's. In `packages/adapter-utils/src/sandbox-callback-bridge.ts` at tag `v2026.1012.0`, `DEFAULT_BRIDGE_ITERATION_TIMEOUT_MS` is `10000`. `startSandboxCallbackBridgeWorker` in `execution-target.ts` does not pass `iterationTimeoutMs`, so every queue_v1 request uses that default. The in-sandbox client waits 30 seconds (`PAPERCLIP_BRIDGE_RESPONSE_TIMEOUT_MS`). The host fails the request first and marks the outcome `indeterminate` when the Paperclip API call may already have started. A comment can exist even though the agent saw a failure. This plugin must not retry that command: a second attempt can post the comment twice.

One callback is several sandbox commands, one after another: list the queue, `wc` the request, `base64` it, write the response, remove the request. Each command is a Vercel `runCommand` API round trip. Five round trips inside 10 seconds is tight, and it gets tighter when run-log tailing (Paperclip sandbox setting `streamRunLogs`, default on) is also executing commands. That matches an intermittent failure: the same route works when the API is fast and fails when it is not.

What this plugin does about it:

- Bridge commands are recognized by `PAPERCLIP_SANDBOX_EXEC_CHANNEL=bridge`, which Paperclip sets on those execs. They run as the host sent them. They do not source login profiles.
- Response bodies are piped as stdin on that same `runCommand`. The plugin does not stage a temp file and does not spend a second call deleting it.
- Each bridge command logs the sandbox id, the executable name, the duration, the exit code, and whether it timed out. A command that takes 2 seconds or more, or times out, is a warning. The log does not include the script, stdin, or environment values.
- The plugin cannot raise the 10 second deadline. `timeoutMs` on the environment is the run limit and the per-command cap Paperclip already clamps to 30 seconds (`MAX_BRIDGE_CONTROL_COMMAND_TIMEOUT_MS`). It is not the iteration budget.

Smallest upstream change, in Paperclip `v2026.1012.0`: at the `startSandboxCallbackBridgeWorker({...})` call in `packages/adapter-utils/src/execution-target.ts`, pass `iterationTimeoutMs: 20_000`. Twenty seconds still finishes before the in-sandbox 30 second client deadline, and it leaves room for several Vercel API round trips plus the local Paperclip API call. Do not set it to 30 seconds. The alternative one-line change is raising `DEFAULT_BRIDGE_ITERATION_TIMEOUT_MS` from `10000` to `20000` in `sandbox-callback-bridge.ts`. Either change is in Paperclip, not in this package.

Until that ships, set the sandbox environment's `streamRunLogs` to `false` if callbacks time out. That turns off the extra log-tail commands. Live logs then arrive at the end of the run. This is a Paperclip sandbox setting, not a Vercel provider field.

### MCP servers and Tailscale

MCP servers configured on the agent run inside the sandbox. With `joinTailscale` left off, the microVM has no route to the tailnet. A server whose URL is the Paperclip Tailscale hostname fails with `ENOTFOUND`. That is separate from Paperclip API comments and status updates, which use the loopback bridge above.

To reach a tailnet MCP server, set `joinTailscale` and supply an ephemeral tagged auth key. Kernel Tailscale was not verified on a live Vercel microVM. The other options are an MCP URL the public internet can resolve, or leaving that MCP server off this environment. Turning on Tailscale does not change the 10 second bridge deadline.

`joinTailscale` is a separate, optional path for anything else on the tailnet (a private git host, an internal API). When it is on, the plugin installs Tailscale if `tailscale` is missing, starts `tailscaled` when the socket is absent, and runs `tailscale up --ephemeral` with the tags from config. The auth key is passed only as `TS_AUTHKEY` on that command. It is not written into the script, the sandbox create environment, or logs.

That join uses kernel networking. Userspace networking (`--tun=userspace-networking`) is not used, because it does not give ordinary processes a route to the tailnet. Whether a Vercel Sandbox microVM exposes `/dev/net/tun` was **not** verified against a live VM. If the join fails, acquire fails and the sandbox is stopped.

## Cost

Rates below are the Pro / Enterprise `iad1` figures from [Vercel Sandbox pricing](https://vercel.com/docs/vercel-sandbox/pricing) as fetched on 2026-10-20. Other regions differ. Confirm the current page before budgeting.

| Meter | iad1 rate | What this plugin does |
| --- | --- | --- |
| Active CPU | $0.128 per vCPU-hour | Billed only while the CPU is busy. Time waiting on a model call does not count. Default is 2 vCPU. |
| Provisioned memory | $0.0212 per GB-hour | 2 GB per vCPU, billed for the whole session (1 minute minimum). A default sandbox is 4 GB. |
| Sandbox creations | $0.60 per 1,000,000 | One `Sandbox.create` per run, plus one per connection test. |
| Downloads | free | Workspace upload and package downloads are inbound. |
| Egress and exposed ports | $0.15 per GB on Pro | This plugin does not expose ports. Outbound traffic the agent generates is billable. |
| Snapshot storage | $0.08 per GB-month | Not used. `persistent: false` discards the VM on stop. |

Vercel's own 10% CPU example for a 2 vCPU / 4 GB sandbox is about $0.009 for 5 minutes in `iad1`. The same shape held for a full hour is about $0.11 of CPU plus memory. A full hour at 100% CPU is about $0.26 of CPU plus about $0.085 of memory. Creation cost is negligible at this volume.

Hobby includes 5 Active CPU hours, 420 GB-hours of memory, and 5,000 creations per month, then pauses creation until the next cycle. Hobby sessions cannot exceed 45 minutes. Pro and Enterprise allow a 24 hour Vercel session; this plugin still stops at 60 minutes.

## Known limits

- Paperclip copies the workspace in and the results out. Nothing else on the Paperclip host is visible. An agent that reads a host-only path, such as gbrain on the Mac that runs Paperclip, will not find it inside the microVM.
- The sandbox is ephemeral. A later run does not see the previous sandbox's filesystem, installed packages, or Tailscale node. Installed packages have to be installed again, or baked into `image`.
- The universal image supplies Node.js, bash, and tar. Other CLIs have to be on that image or installed by the agent during the run.
- Disk for a current SDK sandbox is 64 GB of ephemeral NVMe. It disappears on stop.
- This plugin does not implement stop-and-retain, reusable leases, template capture, a login PTY, or the HTTP/2 duplex bridge.
- The public sandbox id in `@vercel/sandbox` 3.8 is `sandbox.name` (a name this plugin generates, `paperclip-` plus 20 hex characters). Reconnect uses `Sandbox.get({ name })`. Logs print that id and the session id when the SDK returns one.

## Swap or remove

The integration point is Paperclip's environment driver interface: kind `sandbox_provider`, driver key `vercel`, plugin id `paperclip.vercel-sandbox-provider`. Agents and projects point at an environment. They do not point at this package.

To swap, create another environment (local, SSH, E2B, Daytona, or another sandbox provider) and assign the agent or project to it. The next run uses that environment. This plugin is not on the path.

To remove the plugin:

```sh
paperclipai plugin uninstall paperclip.vercel-sandbox-provider
```

Add `--force` only when plugin config should be purged too. Environments whose provider is still `vercel` fail until they are reassigned or deleted. A lease that has not finished cleanup can block environment deletion; release or destroy that lease first, or wait for the sandbox session timeout. Uninstall does not delete sandboxes that were already leaked. The session timeout on each sandbox is the backstop, and every tested path calls `sandbox.stop()` and logs the sandbox id.

Disabling the plugin (`paperclipai plugin disable paperclip.vercel-sandbox-provider`) keeps its config and stops new runs from using it. Re-enable with `plugin enable`.

## Development

```sh
npm ci
npm run ci
```

`npm run ci` runs the secrets grep, ESLint, `tsc`, Vitest, and the build. Tests mock `@vercel/sandbox`. They cover create, command execution, upload, download, the 60-minute ceiling, cleanup on success, failure, cancel, timeout, probe, and shutdown, and redaction of credential values.

Live checks that still need the owner's Paperclip instance are listed in the pull request.
