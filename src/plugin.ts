import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { Sandbox } from "@vercel/sandbox";
import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentLease,
  PluginEnvironmentTerminationReceipt,
  PluginLogger,
} from "@paperclipai/plugin-sdk";
import { buildLoginShellScript, isBridgeExecution, sanitizeCommandEnv } from "./command.js";
import { requireRuntimeConfig, parseDriverConfig, type VercelDriverConfig } from "./config.js";
import { REMOTE_CWD } from "./constants.js";
import { syncIn, syncOut, type SyncSandbox } from "./file-sync.js";
import { collectSecretValues, redactError, redactSecrets, sensitiveEnvValues } from "./redact.js";
import { readRunClock, remainingRunMs, resolveSessionDurationMs, runLimitExceededMessage, type RunClock } from "./run-limit.js";
import { buildTailscaleLaunch } from "./tailscale.js";

interface TrackedSandbox {
  sandbox: Sandbox;
  clock: RunClock;
  secrets: string[];
}

const tracked = new Map<string, TrackedSandbox>();

let logger: PluginLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function sandboxName(): string {
  return `paperclip-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function credentialSecrets(config: VercelDriverConfig): string[] {
  return collectSecretValues({
    token: config.token,
    teamId: config.teamId,
    projectId: config.projectId,
    tailscaleAuthKey: config.tailscaleAuthKey,
  });
}

function credentials(config: VercelDriverConfig): { token: string; teamId: string; projectId: string } {
  const ready = requireRuntimeConfig({
    token: config.token,
    teamId: config.teamId,
    projectId: config.projectId,
    image: config.image,
    vcpus: config.vcpus,
    region: config.region,
    runLimitMs: config.runLimitMs,
    joinTailscale: config.joinTailscale,
    tailscaleAuthKey: config.tailscaleAuthKey,
    tailscaleTags: config.tailscaleTags.join(","),
    tailscaleHostname: config.tailscaleHostname,
  });
  return { token: ready.token!, teamId: ready.teamId!, projectId: ready.projectId! };
}

function describeSandbox(sandbox: Sandbox): { sandboxId: string; sessionId?: string } {
  let sessionId: string | undefined;
  try {
    sessionId = sandbox.currentSession().sessionId;
  } catch {
    sessionId = undefined;
  }
  return sessionId ? { sandboxId: sandbox.name, sessionId } : { sandboxId: sandbox.name };
}

function log(level: "info" | "warn" | "error", message: string, meta: Record<string, unknown>, secrets: readonly string[]): void {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    safe[key] = typeof value === "string" ? redactSecrets(value, secrets) : value;
  }
  logger[level](redactSecrets(message, secrets), safe);
}

function isAlreadyStopped(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    message?: string;
    status?: number;
    response?: { status?: number };
    json?: { code?: string; message?: string };
  };
  const status = record.status ?? record.response?.status;
  if (status === 404 || status === 409 || status === 410) return true;
  const text = `${record.json?.code ?? ""} ${record.json?.message ?? ""} ${record.message ?? ""}`;
  return /not[_ ]found|already stopped|no longer running|not running|sandbox_not_found/i.test(text);
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: string; message?: string };
  return /timeout|timed out/i.test(`${record.name ?? ""} ${record.message ?? ""}`);
}

async function commandOutput(result: { stdout(): Promise<string>; stderr(): Promise<string> }, secrets: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const [stdout, stderr] = await Promise.all([
    result.stdout().catch((error: unknown) => redactError(error, secrets).message),
    result.stderr().catch((error: unknown) => redactError(error, secrets).message),
  ]);
  return {
    stdout: redactSecrets(stdout, secrets),
    stderr: redactSecrets(stderr, secrets),
  };
}

async function stopSandbox(name: string, config: VercelDriverConfig, reason: string): Promise<PluginEnvironmentTerminationReceipt> {
  const secrets = credentialSecrets(config);
  const existing = tracked.get(name);
  try {
    const sandbox = existing?.sandbox ?? await Sandbox.get({ name, ...credentials(config) });
    const identity = describeSandbox(sandbox);
    log("info", "Stopping Vercel sandbox", { ...identity, reason }, secrets);
    try {
      await sandbox.stop();
      log("info", "Stopped Vercel sandbox", { ...identity, reason }, secrets);
    } catch (error) {
      if (!isAlreadyStopped(error)) throw error;
      log("info", "Vercel sandbox already stopped", { ...identity, reason }, secrets);
    }
    tracked.delete(name);
    return { providerLeaseId: name, state: "stopped" };
  } catch (error) {
    if (isAlreadyStopped(error)) {
      tracked.delete(name);
      log("info", "Vercel sandbox already stopped", { sandboxId: name, reason }, secrets);
      return { providerLeaseId: name, state: "destroyed" };
    }
    log("error", "Failed to stop Vercel sandbox", { sandboxId: name, reason, error: redactError(error, secrets).message }, secrets);
    throw redactError(error, secrets);
  }
}

async function createSandbox(input: {
  config: VercelDriverConfig;
  companyId: string;
  environmentId: string;
  durationMs: number;
}): Promise<Sandbox> {
  const name = sandboxName();
  try {
    return await Sandbox.create({
      name,
      image: input.config.image,
      timeout: input.durationMs,
      persistent: false,
      resources: { vcpus: input.config.vcpus },
      ...(input.config.region ? { region: input.config.region } : {}),
      ...credentials(input.config),
      tags: {
        paperclip: "vercel",
        company: input.companyId,
        environment: input.environmentId,
      },
    });
  } catch (error) {
    await stopSandbox(name, input.config, "create_failure").catch(() => undefined);
    throw error;
  }
}

async function ensureWorkspace(sandbox: Sandbox, secrets: readonly string[]): Promise<void> {
  const result = await sandbox.runCommand({ cmd: "mkdir", args: ["-p", REMOTE_CWD] });
  if (result.exitCode !== 0) {
    const output = await commandOutput(result, secrets);
    throw new Error(`Failed to create sandbox workspace: ${output.stderr || output.stdout}`);
  }
}

async function joinTailscale(sandbox: Sandbox, config: VercelDriverConfig, secrets: readonly string[]): Promise<void> {
  const launch = buildTailscaleLaunch({ config, sandboxName: sandbox.name });
  const identity = describeSandbox(sandbox);
  log("info", "Joining Tailscale from Vercel sandbox", identity, secrets);
  const result = await sandbox.runCommand({
    cmd: "bash",
    args: ["-c", launch.script],
    cwd: REMOTE_CWD,
    env: launch.env,
    sudo: false,
    timeoutMs: Math.min(config.runLimitMs, 180_000),
  });
  if (result.exitCode !== 0) {
    const output = await commandOutput(result, [...secrets, ...Object.values(launch.env)]);
    throw new Error(`Tailscale join failed: ${output.stderr || output.stdout}`);
  }
}

function leaseFor(sandbox: Sandbox, config: VercelDriverConfig, clock: RunClock, resumed: boolean): PluginEnvironmentLease {
  return {
    providerLeaseId: sandbox.name,
    expiresAt: new Date(clock.startedAt + clock.runLimitMs).toISOString(),
    metadata: {
      provider: "vercel",
      shellCommand: "bash",
      sandboxId: sandbox.name,
      remoteCwd: REMOTE_CWD,
      image: config.image,
      vcpus: config.vcpus,
      region: config.region,
      runLimitMs: clock.runLimitMs,
      startedAt: new Date(clock.startedAt).toISOString(),
      resumedLease: resumed,
      joinTailscale: config.joinTailscale,
    },
  };
}

/** A bridge exec slower than this is logged as a warning. The host's 10s budget is not ours to raise. */
const BRIDGE_SLOW_COMMAND_MS = 2_000;

function bridgeStdin(body: string): Readable {
  return Readable.from([Buffer.from(body, "utf8")]);
}

function exceededResult(sandboxId: string, runLimitMs: number): PluginEnvironmentExecuteResult {
  return {
    exitCode: null,
    timedOut: true,
    stdout: "",
    stderr: `${runLimitExceededMessage({ sandboxId, runLimitMs })}\n`,
  };
}

async function connect(name: string, config: VercelDriverConfig, clock: RunClock | null): Promise<TrackedSandbox> {
  const existing = tracked.get(name);
  if (existing) return existing;
  const sandbox = await Sandbox.get({ name, ...credentials(config) });
  const resolved = clock ?? { startedAt: Date.now(), runLimitMs: config.runLimitMs };
  const record = { sandbox, clock: resolved, secrets: credentialSecrets(config) };
  tracked.set(name, record);
  return record;
}

const plugin = definePlugin({
  async setup(ctx) {
    logger = ctx.logger;
    ctx.logger.info("Vercel sandbox provider plugin ready");
  },

  async onShutdown() {
    const names = [...tracked.keys()];
    await Promise.all(names.map(async (name) => {
      const record = tracked.get(name);
      if (!record) return;
      try {
        log("info", "Stopping Vercel sandbox", { ...describeSandbox(record.sandbox), reason: "shutdown" }, record.secrets);
        await record.sandbox.stop();
        log("info", "Stopped Vercel sandbox", { sandboxId: name, reason: "shutdown" }, record.secrets);
      } catch (error) {
        if (isAlreadyStopped(error)) {
          log("info", "Vercel sandbox already stopped", { sandboxId: name, reason: "shutdown" }, record.secrets);
          return;
        }
        log("error", "Failed to stop Vercel sandbox", { sandboxId: name, reason: "shutdown", error: redactError(error, record.secrets).message }, record.secrets);
      } finally {
        tracked.delete(name);
      }
    }));
  },

  async onHealth() {
    return { status: "ok", message: "Vercel sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(params) {
    const parsed = parseDriverConfig(params.config);
    if (!parsed.ok) return { ok: false, errors: parsed.errors, warnings: parsed.warnings };
    return { ok: true, warnings: parsed.warnings, normalizedConfig: parsed.normalizedConfig };
  },

  async onEnvironmentProbe(params) {
    const config = requireRuntimeConfig(params.config);
    const secrets = credentialSecrets(config);
    const durationMs = Math.min(config.runLimitMs, 90_000);
    let sandbox: Sandbox | null = null;
    try {
      sandbox = await createSandbox({
        config,
        companyId: params.companyId,
        environmentId: params.environmentId,
        durationMs,
      });
      tracked.set(sandbox.name, { sandbox, clock: { startedAt: Date.now(), runLimitMs: durationMs }, secrets });
      const identity = describeSandbox(sandbox);
      log("info", "Created Vercel sandbox", { ...identity, reason: "probe" }, secrets);
      await ensureWorkspace(sandbox, secrets);
      const result = await sandbox.runCommand({ cmd: "bash", args: ["-lc", "command -v node && command -v tar && command -v bash"], cwd: REMOTE_CWD });
      const output = await commandOutput(result, secrets);
      return {
        ok: result.exitCode === 0,
        summary: result.exitCode === 0
          ? `Connected to Vercel sandbox ${sandbox.name}.`
          : `Vercel sandbox booted but is missing node, tar, or bash.`,
        metadata: {
          provider: "vercel",
          ...identity,
          image: config.image,
          vcpus: config.vcpus,
          region: config.region,
          runLimitMs: config.runLimitMs,
          stdout: output.stdout,
          stderr: output.stderr,
        },
      };
    } catch (error) {
      const message = redactError(error, secrets).message;
      return {
        ok: false,
        summary: "Vercel sandbox probe failed.",
        metadata: { provider: "vercel", error: message },
      };
    } finally {
      if (sandbox) {
        await stopSandbox(sandbox.name, config, "probe").catch((error: unknown) => {
          log("error", "Failed to stop Vercel sandbox", { sandboxId: sandbox?.name, reason: "probe", error: redactError(error, secrets).message }, secrets);
        });
      }
    }
  },

  async onEnvironmentAcquireLease(params: PluginEnvironmentAcquireLeaseParams): Promise<PluginEnvironmentLease> {
    const config = requireRuntimeConfig(params.config);
    const secrets = credentialSecrets(config);
    const now = Date.now();
    const durationMs = resolveSessionDurationMs({
      runLimitMs: config.runLimitMs,
      requestedExpiresAt: params.requestedExpiresAt,
      now,
    });
    let sandbox: Sandbox | null = null;
    try {
      sandbox = await createSandbox({
        config,
        companyId: params.companyId,
        environmentId: params.environmentId,
        durationMs,
      });
      const clock: RunClock = { startedAt: now, runLimitMs: durationMs };
      const record: TrackedSandbox = { sandbox, clock, secrets };
      tracked.set(sandbox.name, record);
      log("info", "Created Vercel sandbox", { ...describeSandbox(sandbox), reason: "acquire", runLimitMs: durationMs }, secrets);
      await ensureWorkspace(sandbox, secrets);
      if (config.joinTailscale) await joinTailscale(sandbox, config, secrets);
      return leaseFor(sandbox, config, clock, false);
    } catch (error) {
      if (sandbox) await stopSandbox(sandbox.name, config, "acquire_failure").catch(() => undefined);
      throw redactError(error, secrets);
    }
  },

  async onEnvironmentResumeLease(params): Promise<PluginEnvironmentLease> {
    const config = requireRuntimeConfig(params.config);
    if (params.providerLeaseId) {
      await stopSandbox(params.providerLeaseId, config, "resume_rejected");
    }
    return { providerLeaseId: null, metadata: { expired: true, provider: "vercel" } };
  },

  async onEnvironmentReleaseLease(params): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (params.resourceDisposition === "stop_and_retain") {
      throw new Error(
        "This Vercel sandbox provider cannot stop a sandbox and keep its files. Every sandbox is ephemeral. Point the agent at another environment to keep a workspace across runs.",
      );
    }
    if (!params.providerLeaseId) return;
    const config = requireRuntimeConfig(params.config);
    const reason = params.cancelActiveWork ? "cancel" : "release";
    return await stopSandbox(params.providerLeaseId, config, reason);
  },

  async onEnvironmentDestroyLease(params): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = requireRuntimeConfig(params.config);
    const receipt = await stopSandbox(params.providerLeaseId, config, "destroy");
    return { ...receipt, state: receipt.state === "stopped" ? "destroyed" : receipt.state };
  },

  async onEnvironmentRealizeWorkspace(params) {
    const remoteCwd = typeof params.lease.metadata?.remoteCwd === "string" && params.lease.metadata.remoteCwd.trim().length > 0
      ? params.lease.metadata.remoteCwd.trim()
      : params.workspace.remotePath ?? REMOTE_CWD;
    if (params.lease.providerLeaseId) {
      const config = requireRuntimeConfig(params.config);
      const clock = readRunClock(params.lease.metadata, null);
      const record = await connect(params.lease.providerLeaseId, config, clock);
      await ensureWorkspace(record.sandbox, record.secrets);
    }
    return { cwd: remoteCwd, metadata: { provider: "vercel", remoteCwd } };
  },

  async onEnvironmentExecute(params: PluginEnvironmentExecuteParams): Promise<PluginEnvironmentExecuteResult> {
    if (!params.lease.providerLeaseId) {
      return { exitCode: 1, timedOut: false, stdout: "", stderr: "No provider lease ID available for execution.\n" };
    }
    const config = requireRuntimeConfig(params.config);
    const clock = readRunClock(params.lease.metadata, tracked.get(params.lease.providerLeaseId)?.clock ?? null);
    const record = await connect(params.lease.providerLeaseId, config, clock ?? { startedAt: Date.now(), runLimitMs: config.runLimitMs });
    const secrets = [
      ...record.secrets,
      ...sensitiveEnvValues(params.env),
    ];
    const now = Date.now();
    const remaining = remainingRunMs(record.clock, now);
    if (remaining <= 0) {
      await stopSandbox(record.sandbox.name, config, "run_limit");
      return exceededResult(record.sandbox.name, record.clock.runLimitMs);
    }
    const requested = typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : remaining;
    const budget = Math.min(requested, remaining);
    const boundByRunLimit = budget >= remaining - 1;
    const commandEnv = sanitizeCommandEnv(params.env);
    const bridge = isBridgeExecution(commandEnv);
    // queue_v1 bridge commands are short file operations. Paperclip gives the
    // whole read/forward/write about 10s. Skip login profiles, and pipe stdin
    // on the same runCommand. A staged stdin file would add a write plus a
    // later rm, two extra Vercel API calls inside that budget.
    let stdinPath: string | null = null;
    let stdin: Readable | undefined;
    if (params.stdin != null) {
      if (bridge) {
        stdin = bridgeStdin(params.stdin);
      } else {
        stdinPath = `/tmp/paperclip-stdin-${randomUUID()}`;
        await record.sandbox.writeFiles([{ path: stdinPath, content: Buffer.from(params.stdin), mode: 0o600 }]);
      }
    }
    const script = bridge
      ? null
      : buildLoginShellScript({
          command: params.command,
          args: params.args ?? [],
          stdinPath,
        });
    const startedAt = Date.now();
    const logBridge = (outcome: { exitCode: number | null; timedOut: boolean }): void => {
      const durationMs = Date.now() - startedAt;
      const meta = {
        sandboxId: record.sandbox.name,
        command: params.command,
        durationMs,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        channel: "bridge",
      };
      const level = outcome.timedOut || durationMs >= BRIDGE_SLOW_COMMAND_MS ? "warn" : "info";
      log(level, "Vercel sandbox bridge command", meta, secrets);
    };
    try {
      const result = await record.sandbox.runCommand({
        cmd: bridge ? params.command : "bash",
        args: bridge ? (params.args ?? []) : ["-c", script ?? ""],
        cwd: params.cwd || REMOTE_CWD,
        env: commandEnv,
        ...(stdin ? { stdin } : {}),
        timeoutMs: budget,
      });
      const output = await commandOutput(result, secrets);
      if (bridge) logBridge({ exitCode: result.exitCode, timedOut: false });
      return { exitCode: result.exitCode, timedOut: false, stdout: output.stdout, stderr: output.stderr };
    } catch (error) {
      if (isTimeoutError(error) && (boundByRunLimit || remainingRunMs(record.clock, Date.now()) <= 1_000)) {
        if (bridge) logBridge({ exitCode: null, timedOut: true });
        await stopSandbox(record.sandbox.name, config, "run_limit").catch(() => undefined);
        return exceededResult(record.sandbox.name, record.clock.runLimitMs);
      }
      if (isTimeoutError(error)) {
        if (bridge) logBridge({ exitCode: null, timedOut: true });
        return {
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: `${redactError(error, secrets).message}\n`,
        };
      }
      if (bridge) logBridge({ exitCode: null, timedOut: false });
      throw redactError(error, secrets);
    } finally {
      if (stdinPath) {
        await record.sandbox.runCommand({ cmd: "rm", args: ["-f", stdinPath] }).catch(() => undefined);
      }
    }
  },

  async onEnvironmentSyncIn(params) {
    const config = requireRuntimeConfig(params.config);
    if (!params.lease.providerLeaseId) throw new Error("No provider lease ID available for upload.");
    const record = await connect(params.lease.providerLeaseId, config, readRunClock(params.lease.metadata, null));
    try {
      return await syncIn(record.sandbox as unknown as SyncSandbox, params.operations);
    } catch (error) {
      throw redactError(error, record.secrets);
    }
  },

  async onEnvironmentSyncOut(params) {
    const config = requireRuntimeConfig(params.config);
    if (!params.lease.providerLeaseId) throw new Error("No provider lease ID available for download.");
    const record = await connect(params.lease.providerLeaseId, config, readRunClock(params.lease.metadata, null));
    try {
      return await syncOut(record.sandbox as unknown as SyncSandbox, params.operations);
    } catch (error) {
      throw redactError(error, record.secrets);
    }
  },
});

export default plugin;

/** Test-only view of sandboxes this process still considers running. */
export function trackedSandboxCount(): number {
  return tracked.size;
}

export function resetTrackedSandboxes(): void {
  tracked.clear();
}
