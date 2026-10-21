import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());
const mockGet = vi.hoisted(() => vi.fn());

vi.mock("@vercel/sandbox", () => ({
  Sandbox: {
    create: mockCreate,
    get: mockGet,
  },
}));

import plugin, { resetTrackedSandboxes, trackedSandboxCount } from "./plugin.js";
import { MAX_RUN_LIMIT_MS } from "./constants.js";

const TOKEN = "vercel-test-token-value";
const TEAM = "team-test-value";
const PROJECT = "project-test-value";
const TAILSCALE_KEY = "tailscale-ephemeral-test-key";
const AGENT_KEY = "anthropic-test-credential";
const GITHUB_TOKEN = "github-test-credential";

interface MockSandbox {
  name: string;
  stopped: boolean;
  stop: ReturnType<typeof vi.fn>;
  runCommand: ReturnType<typeof vi.fn>;
  writeFiles: ReturnType<typeof vi.fn>;
  readFileToBuffer: ReturnType<typeof vi.fn>;
  mkDir: ReturnType<typeof vi.fn>;
  currentSession: () => { sessionId: string };
  fs: {
    readdir: ReturnType<typeof vi.fn>;
    stat: ReturnType<typeof vi.fn>;
    lstat: ReturnType<typeof vi.fn>;
  };
}

function finished(stdout = "", stderr = "", exitCode = 0) {
  return {
    exitCode,
    stdout: async () => stdout,
    stderr: async () => stderr,
  };
}

function createMockSandbox(name: string): MockSandbox {
  const sandbox: MockSandbox = {
    name,
    stopped: false,
    stop: vi.fn(async () => {
      sandbox.stopped = true;
    }),
    runCommand: vi.fn(async () => finished()),
    writeFiles: vi.fn(async () => undefined),
    readFileToBuffer: vi.fn(async () => Buffer.from("from-sandbox")),
    mkDir: vi.fn(async (dir: string) => {
      throw new Error(`error creating directory: No such file or directory (${dir})`);
    }),
    currentSession: () => ({ sessionId: `session-${name}` }),
    fs: {
      readdir: vi.fn(async () => []),
      stat: vi.fn(),
      lstat: vi.fn(),
    },
  };
  return sandbox;
}

const live = new Map<string, MockSandbox>();

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    token: TOKEN,
    teamId: TEAM,
    projectId: PROJECT,
    ...overrides,
  };
}

const logs: { level: string; message: string; meta?: Record<string, unknown> }[] = [];

async function setup() {
  logs.length = 0;
  await plugin.definition.setup?.({
    logger: {
      info: (message: string, meta?: Record<string, unknown>) => logs.push({ level: "info", message, meta }),
      warn: (message: string, meta?: Record<string, unknown>) => logs.push({ level: "warn", message, meta }),
      error: (message: string, meta?: Record<string, unknown>) => logs.push({ level: "error", message, meta }),
      debug: (message: string, meta?: Record<string, unknown>) => logs.push({ level: "debug", message, meta }),
    },
  } as never);
}

async function acquire(config: Record<string, unknown> = baseConfig(), now = 1_700_000_000_000) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  return plugin.definition.onEnvironmentAcquireLease?.({
    driverKey: "vercel",
    companyId: "company-1",
    environmentId: "env-1",
    runId: "run-1",
    config,
  });
}

beforeEach(async () => {
  mockCreate.mockReset();
  mockGet.mockReset();
  live.clear();
  resetTrackedSandboxes();
  vi.restoreAllMocks();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.GH_TOKEN;
  delete process.env.VERCEL_TOKEN;
  delete process.env.VERCEL_OIDC_TOKEN;
  mockCreate.mockImplementation(async (params: { name: string }) => {
    const sandbox = createMockSandbox(params.name);
    live.set(params.name, sandbox);
    return sandbox;
  });
  mockGet.mockImplementation(async (params: { name: string }) => {
    const sandbox = live.get(params.name);
    if (!sandbox || sandbox.stopped) {
      const error = new Error(`sandbox not found: ${params.name}`);
      Object.assign(error, { response: { status: 404 } });
      throw error;
    }
    return sandbox;
  });
  await setup();
});

function logText(): string {
  return JSON.stringify(logs);
}

describe("Vercel sandbox provider", () => {
  it("rejects a run limit above 60 minutes and accepts a lower one", async () => {
    const tooHigh = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "vercel",
      config: baseConfig({ runLimitMs: MAX_RUN_LIMIT_MS + 1 }),
    });
    expect(tooHigh?.ok).toBe(false);
    expect(tooHigh?.errors?.join(" ")).toMatch(/60 minutes/);

    const lower = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "vercel",
      config: baseConfig({ runLimitMs: 15 * 60 * 1000 }),
    });
    expect(lower?.ok).toBe(true);
    expect(lower?.normalizedConfig).toMatchObject({
      runLimitMs: 15 * 60 * 1000,
      timeoutMs: 15 * 60 * 1000,
      reuseLease: false,
    });
  });

  it("creates a non-persistent sandbox and stops it on release", async () => {
    const lease = await acquire();
    expect(lease?.providerLeaseId).toMatch(/^paperclip-/);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      timeout: MAX_RUN_LIMIT_MS,
      persistent: false,
      resources: { vcpus: 2 },
      image: "vercel/sandbox/universal",
      token: TOKEN,
      teamId: TEAM,
      projectId: PROJECT,
    }));
    const created = live.get(lease!.providerLeaseId!)!;
    expect(created.runCommand).toHaveBeenCalledWith(expect.objectContaining({ cmd: "mkdir" }));
    expect(logText()).toContain(created.name);
    expect(logText()).not.toContain(TOKEN);

    const receipt = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      providerLeaseId: lease!.providerLeaseId,
    });
    expect(receipt).toMatchObject({ providerLeaseId: lease?.providerLeaseId, state: "stopped" });
    expect(created.stop).toHaveBeenCalledOnce();
    expect(trackedSandboxCount()).toBe(0);

    const again = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      providerLeaseId: lease!.providerLeaseId,
    });
    expect(again).toMatchObject({ state: "destroyed" });
    expect(created.stop).toHaveBeenCalledOnce();
    expect(logText()).toContain(created.name);
    expect(logText()).not.toContain(TOKEN);
  });

  it("passes agent credentials only from the command env and redacts them from output", async () => {
    process.env.ANTHROPIC_API_KEY = "host-anthropic-should-not-leak";
    process.env.GH_TOKEN = "host-github-should-not-leak";
    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    sandbox.runCommand.mockImplementation(async (params: { cmd: string; args?: string[]; env?: Record<string, string> }) => {
      const script = params.args?.join(" ") ?? "";
      if (script.includes(AGENT_KEY) || script.includes(GITHUB_TOKEN)) {
        throw new Error("secret interpolated into the shell script");
      }
      return finished(`stdout ${AGENT_KEY}`, `stderr ${GITHUB_TOKEN}`);
    });

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "claude",
      args: ["--version"],
      env: {
        ANTHROPIC_API_KEY: AGENT_KEY,
        GH_TOKEN: GITHUB_TOKEN,
        CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-test-credential",
      },
    });

    const agentCall = sandbox.runCommand.mock.calls.map((call) => call[0]).find((params) => params.cmd === "bash" && params.env);
    expect(agentCall.env).toMatchObject({
      ANTHROPIC_API_KEY: AGENT_KEY,
      GH_TOKEN: GITHUB_TOKEN,
    });
    expect(agentCall.env.ANTHROPIC_API_KEY).not.toBe(process.env.ANTHROPIC_API_KEY);
    expect(mockCreate.mock.calls[0][0].env).toBeUndefined();
    expect(result?.stdout).not.toContain(AGENT_KEY);
    expect(result?.stderr).not.toContain(GITHUB_TOKEN);
    expect(result?.stdout).toContain("[redacted]");
    expect(sandbox.stop).not.toHaveBeenCalled();
  });

  it("stops the sandbox when the run reaches the hard limit", async () => {
    const start = 1_700_000_000_000;
    const lease = await acquire(baseConfig({ runLimitMs: 30 * 60 * 1000 }), start);
    const sandbox = live.get(lease!.providerLeaseId!)!;
    vi.spyOn(Date, "now").mockReturnValue(start + 30 * 60 * 1000 + 1);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig({ runLimitMs: 30 * 60 * 1000 }),
      lease: lease!,
      command: "claude",
      args: [],
    });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(result?.stderr).toMatch(/hard limit of 30 minutes/);
    expect(result?.stderr).toMatch(/maximum 60 minutes/);
    expect(result?.stderr).toMatch(/Split this task into smaller tasks or send it to another run target/);
    expect(result?.stderr).toMatch(/sandbox was stopped/i);
    expect(sandbox.stop).toHaveBeenCalledOnce();
    expect(sandbox.runCommand.mock.calls.some((call) => String(call[0].args).includes("claude"))).toBe(false);
  });

  it("stops the sandbox when a command hits the run limit and keeps a shorter command timeout", async () => {
    const start = 1_700_000_000_000;
    const lease = await acquire(baseConfig(), start);
    const sandbox = live.get(lease!.providerLeaseId!)!;
    sandbox.runCommand.mockImplementation(async (params: { args?: string[] }) => {
      if ((params.args ?? []).join(" ").includes("claude")) {
        throw Object.assign(new Error(`command timed out near ${TOKEN}`), { name: "TimeoutError" });
      }
      return finished();
    });

    const limited = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "claude",
      args: ["run"],
    });
    expect(limited?.timedOut).toBe(true);
    expect(limited?.stderr).toMatch(/60 minutes/);
    expect(limited?.stderr).not.toContain(TOKEN);
    expect(sandbox.stop).toHaveBeenCalledOnce();

    const second = await acquire(baseConfig(), start);
    const other = live.get(second!.providerLeaseId!)!;
    other.runCommand.mockImplementation(async (params: { args?: string[] }) => {
      if ((params.args ?? []).join(" ").includes("sleep")) {
        throw Object.assign(new Error("command timed out"), { name: "TimeoutError" });
      }
      return finished();
    });
    const short = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: second!,
      command: "sleep",
      args: ["2"],
      timeoutMs: 1_000,
    });
    expect(short?.timedOut).toBe(true);
    expect(short?.stderr).not.toMatch(/hard limit/);
    expect(other.stop).not.toHaveBeenCalled();
  });

  it("stops the sandbox on acquire failure, probe failure, cancel, destroy, and shutdown", async () => {
    mockCreate.mockImplementationOnce(async (params: { name: string }) => {
      const sandbox = createMockSandbox(params.name);
      live.set(params.name, sandbox);
      sandbox.runCommand.mockRejectedValueOnce(new Error(`mkdir failed ${TOKEN}`));
      return sandbox;
    });
    await expect(acquire()).rejects.toThrow(/\[redacted\]/);
    expect([...live.values()][0]?.stop).toHaveBeenCalled();
    expect(String((await Promise.resolve([...live.values()][0]?.stop.mock.invocationCallOrder)))).toBeTruthy();
    const acquireLogs = logText();
    expect(acquireLogs).not.toContain(TOKEN);

    mockCreate.mockImplementationOnce(async (params: { name: string }) => {
      const sandbox = createMockSandbox(params.name);
      live.set(params.name, sandbox);
      sandbox.runCommand.mockImplementation(async (command: { cmd: string }) => {
        if (command.cmd === "mkdir") return finished();
        return finished("", `missing node ${TOKEN}`, 1);
      });
      return sandbox;
    });
    const probe = await plugin.definition.onEnvironmentProbe?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
    });
    expect(probe?.ok).toBe(false);
    expect(JSON.stringify(probe)).not.toContain(TOKEN);
    expect([...live.values()].at(-1)?.stop).toHaveBeenCalled();

    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    sandbox.runCommand.mockRejectedValue(new Error(`execution failed ${TOKEN}`));
    await expect(plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "claude",
      args: [],
    })).rejects.toThrow(/\[redacted\]/);
    expect(sandbox.stop).not.toHaveBeenCalled();

    const cancelled = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      providerLeaseId: lease!.providerLeaseId,
      cancelActiveWork: true,
    });
    expect(cancelled).toMatchObject({ state: "stopped" });
    expect(sandbox.stop).toHaveBeenCalledOnce();

    const another = await acquire();
    const destroyed = await plugin.definition.onEnvironmentDestroyLease?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      providerLeaseId: another!.providerLeaseId,
    });
    expect(destroyed).toMatchObject({ state: "destroyed" });
    expect(live.get(another!.providerLeaseId!)?.stop).toHaveBeenCalled();

    const lingering = await acquire();
    await plugin.definition.onShutdown?.();
    expect(live.get(lingering!.providerLeaseId!)?.stop).toHaveBeenCalled();
    expect(trackedSandboxCount()).toBe(0);
    expect(logText()).not.toContain(TOKEN);
  });

  it("stops a sandbox when create fails and refuses to retain files", async () => {
    mockCreate.mockRejectedValueOnce(new Error(`create failed ${TOKEN}`));
    await expect(acquire()).rejects.toThrow(/\[redacted\]/);
    expect(mockGet).toHaveBeenCalledWith(expect.objectContaining({
      name: expect.stringMatching(/^paperclip-/),
      token: TOKEN,
    }));
    expect(logText()).not.toContain(TOKEN);

    const lease = await acquire();
    await expect(plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      providerLeaseId: lease!.providerLeaseId,
      resourceDisposition: "stop_and_retain",
    })).rejects.toThrow(/cannot stop a sandbox and keep its files/);
    expect(live.get(lease!.providerLeaseId!)?.stop).not.toHaveBeenCalled();
  });

  it("stops the sandbox after a successful probe", async () => {
    const probe = await plugin.definition.onEnvironmentProbe?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
    });
    expect(probe?.ok).toBe(true);
    expect(probe?.summary).toMatch(/paperclip-/);
    const sandbox = [...live.values()].at(-1);
    expect(sandbox?.stop).toHaveBeenCalledOnce();
    expect(trackedSandboxCount()).toBe(0);
    expect(logText()).toContain(sandbox?.name);
    expect(logText()).not.toContain(TOKEN);
  });

  it("passes cpu, image, and region through to Sandbox.create", async () => {
    await acquire(baseConfig({ vcpus: 4, image: "vercel/sandbox/node:24", region: "fra1", runLimitMs: 10 * 60 * 1000 }));
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      image: "vercel/sandbox/node:24",
      region: "fra1",
      resources: { vcpus: 4 },
      timeout: 10 * 60 * 1000,
      persistent: false,
    }));
  });

  it("joins Tailscale with an ephemeral tagged key that never appears in the script or logs", async () => {
    const lease = await acquire(baseConfig({
      joinTailscale: true,
      tailscaleAuthKey: TAILSCALE_KEY,
      tailscaleTags: "tag:paperclip",
    }));
    const sandbox = live.get(lease!.providerLeaseId!)!;
    const launch = sandbox.runCommand.mock.calls.map((call) => call[0]).find((params) => String(params.args).includes("tailscale up"));
    expect(launch.env).toEqual({ TS_AUTHKEY: TAILSCALE_KEY });
    expect(launch.args.join("\n")).toContain("--ephemeral");
    expect(launch.args.join("\n")).toContain("--advertise-tags='tag:paperclip'");
    expect(launch.args.join("\n")).not.toContain(TAILSCALE_KEY);
    expect(logText()).not.toContain(TAILSCALE_KEY);
    expect(logText()).toContain(sandbox.name);
  });

  it("uploads and downloads files through the sync hooks", async () => {
    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    const host = await mkdtemp(path.join(tmpdir(), "vercel-sync-"));
    try {
      const source = path.join(host, "notes.txt");
      await writeFile(source, "hello workspace");
      const uploaded = await plugin.definition.onEnvironmentSyncIn?.({
        driverKey: "vercel",
        companyId: "company-1",
        environmentId: "env-1",
        config: baseConfig(),
        lease: lease!,
        operations: [{
          operationId: "in-1",
          files: [{ sourcePath: source, targetPath: "/vercel/sandbox/paperclip-workspace/notes.txt", kind: "file", mode: 0o600 }],
        }],
      });
      expect(uploaded?.operations[0]).toMatchObject({ filesTransferred: 1, bytesTransferred: Buffer.byteLength("hello workspace") });
      expect(sandbox.writeFiles).toHaveBeenCalledWith([
        expect.objectContaining({ path: "/vercel/sandbox/paperclip-workspace/notes.txt", mode: 0o600 }),
      ]);

      const target = path.join(host, "back.txt");
      const downloaded = await plugin.definition.onEnvironmentSyncOut?.({
        driverKey: "vercel",
        companyId: "company-1",
        environmentId: "env-1",
        config: baseConfig(),
        lease: lease!,
        operations: [{
          operationId: "out-1",
          files: [{ sourcePath: "/vercel/sandbox/paperclip-workspace/back.txt", targetPath: target, kind: "file", mode: 0o640 }],
        }],
      });
      expect(downloaded?.operations[0]?.filesTransferred).toBe(1);
      expect(await readFile(target, "utf8")).toBe("from-sandbox");
      expect((await stat(target)).mode & 0o777).toBe(0o640);
    } finally {
      await rm(host, { recursive: true, force: true });
    }
  });

  it("syncs nested workspace and runtime paths with mkdir -p", async () => {
    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    const host = await mkdtemp(path.join(tmpdir(), "vercel-nested-plugin-"));
    try {
      const source = path.join(host, "runtime.sh");
      await writeFile(source, "echo nested");
      const uploaded = await plugin.definition.onEnvironmentSyncIn?.({
        driverKey: "vercel",
        companyId: "company-1",
        environmentId: "env-1",
        config: baseConfig(),
        lease: lease!,
        operations: [{
          operationId: "nested",
          files: [{
            sourcePath: source,
            targetPath: "/vercel/sandbox/paperclip-workspace/.paperclip/runtime/node/bin/runtime.sh",
            kind: "file",
            mode: 0o755,
          }],
        }],
      });
      expect(uploaded?.operations[0]?.filesTransferred).toBe(1);
      expect(sandbox.mkDir).not.toHaveBeenCalled();
      expect(sandbox.runCommand.mock.calls.map((call) => call[0]).some((params) =>
        params.cmd === "mkdir"
        && params.args?.[0] === "-p"
        && params.args?.[1] === "/vercel/sandbox/paperclip-workspace/.paperclip/runtime/node/bin",
      )).toBe(true);

      const target = path.join(host, "back", "src", "pkg", "result.txt");
      const downloaded = await plugin.definition.onEnvironmentSyncOut?.({
        driverKey: "vercel",
        companyId: "company-1",
        environmentId: "env-1",
        config: baseConfig(),
        lease: lease!,
        operations: [{
          operationId: "nested-out",
          files: [{
            sourcePath: "/vercel/sandbox/paperclip-workspace/src/pkg/result.txt",
            targetPath: target,
            kind: "file",
          }],
        }],
      });
      expect(downloaded?.operations[0]?.filesTransferred).toBe(1);
      expect(await readFile(target, "utf8")).toBe("from-sandbox");
      expect(sandbox.mkDir).not.toHaveBeenCalled();
    } finally {
      await rm(host, { recursive: true, force: true });
    }
  });

  it("runs queue_v1 bridge commands directly and pipes stdin on the same call", async () => {
    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    const marker = "bridge-marker-do-not-log";
    const stdinBody = `{"wrote":true,"marker":"${marker}"}\n`;
    const queueScript = `mkdir -p /tmp/paperclip-bridge/queue/requests && cat > /tmp/paperclip-bridge/queue/${marker}.tmp`;
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "bash",
      args: ["-c", queueScript],
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" },
      stdin: stdinBody,
      timeoutMs: 10_000,
    });
    expect(result?.exitCode).toBe(0);
    expect(sandbox.mkDir).not.toHaveBeenCalled();
    expect(sandbox.writeFiles).not.toHaveBeenCalled();
    const bridgeCall = sandbox.runCommand.mock.calls.map((call) => call[0]).find((params) => params.cmd === "bash");
    expect(bridgeCall.args).toEqual(["-c", queueScript]);
    expect(bridgeCall.env).toEqual({ PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" });
    expect(bridgeCall.timeoutMs).toBe(10_000);
    expect(bridgeCall.stdin).toBeDefined();
    const streamed = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      bridgeCall.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      bridgeCall.stdin.on("end", () => resolve(Buffer.concat(chunks)));
      bridgeCall.stdin.on("error", reject);
    });
    expect(streamed.toString("utf8")).toBe(stdinBody);
    expect(sandbox.runCommand.mock.calls.some((call) => call[0].cmd === "rm")).toBe(false);
    expect(logText()).toContain(sandbox.name);
    expect(logText()).toContain("Vercel sandbox bridge command");
    expect(logText()).not.toContain(marker);
    expect(logText()).not.toContain(TOKEN);
  });

  it("keeps the login shell for agent commands and a staged stdin file", async () => {
    const lease = await acquire();
    const sandbox = live.get(lease!.providerLeaseId!)!;
    await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "claude",
      args: ["--version"],
      stdin: "prompt",
    });
    const agentCall = sandbox.runCommand.mock.calls.map((call) => call[0]).find((params) => params.cmd === "bash");
    expect(agentCall.args.join("\n")).toContain("/etc/profile");
    expect(agentCall.args.join("\n")).toContain("claude");
    expect(agentCall.stdin).toBeUndefined();
    expect(sandbox.writeFiles).toHaveBeenCalled();
    expect(logText()).not.toContain("Vercel sandbox bridge command");
  });

  it("logs a slow bridge command and does not stop the sandbox when that command times out", async () => {
    const start = 1_700_000_000_000;
    const lease = await acquire(baseConfig(), start);
    const sandbox = live.get(lease!.providerLeaseId!)!;
    let clock = start;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    sandbox.runCommand.mockImplementation(async (params: { cmd: string }) => {
      if (params.cmd === "bash") {
        clock += 2_500;
        return finished("ok");
      }
      return finished();
    });
    await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "bash",
      args: ["-c", "wc -c < /tmp/paperclip-bridge/queue/requests/one.json"],
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" },
      timeoutMs: 10_000,
    });
    expect(logText()).toContain("\"durationMs\":2500");
    expect(logs.some((entry) => entry.level === "warn" && entry.message === "Vercel sandbox bridge command")).toBe(true);
    expect(sandbox.stop).not.toHaveBeenCalled();

    sandbox.runCommand.mockImplementation(async (params: { cmd: string }) => {
      if (params.cmd === "bash") {
        throw Object.assign(new Error("command timed out"), { name: "TimeoutError" });
      }
      return finished();
    });
    const timedOut = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "vercel",
      companyId: "company-1",
      environmentId: "env-1",
      config: baseConfig(),
      lease: lease!,
      command: "bash",
      args: ["-c", "base64 < /tmp/paperclip-bridge/queue/requests/one.json"],
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" },
      timeoutMs: 10_000,
    });
    expect(timedOut?.timedOut).toBe(true);
    expect(timedOut?.stderr).not.toMatch(/hard limit/);
    expect(sandbox.stop).not.toHaveBeenCalled();
    expect(logText()).not.toContain("one.json");
  });
});
