export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function isValidShellEnvKey(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

/** Set by Paperclip on queue_v1 bridge control commands. Not set on the agent command. */
export const BRIDGE_EXEC_CHANNEL_ENV = "PAPERCLIP_SANDBOX_EXEC_CHANNEL";
export const BRIDGE_EXEC_CHANNEL = "bridge";

export function isBridgeExecution(env: Record<string, string> | undefined): boolean {
  return env?.[BRIDGE_EXEC_CHANNEL_ENV] === BRIDGE_EXEC_CHANNEL;
}

/**
 * Run the command after login profiles so a custom image can put agent CLIs on PATH.
 * Secret values are not interpolated into the script. Pass them on `runCommand`'s
 * `env`, which the process already holds before this shell starts. `exec` keeps
 * that environment.
 */
export function buildLoginShellScript(input: {
  command: string;
  args: string[];
  stdinPath?: string | null;
}): string {
  const commandParts = [shellQuote(input.command), ...input.args.map(shellQuote)].join(" ");
  const redirect = input.stdinPath ? ` < ${shellQuote(input.stdinPath)}` : "";
  return [
    "if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi",
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
    `exec ${commandParts}${redirect}`,
  ].join(" && ");
}

export function sanitizeCommandEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid sandbox environment variable key: ${key}`);
    }
    if (typeof value !== "string") continue;
    sanitized[key] = value;
  }
  return sanitized;
}
