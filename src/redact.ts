const MIN_REDACT_LENGTH = 6;

/**
 * Replace known secret values with a fixed marker.
 * Longer secrets are applied first so a short value cannot split a longer one.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const unique = [...new Set(secrets.filter((value) => value.length >= MIN_REDACT_LENGTH))].sort(
    (left, right) => right.length - left.length,
  );
  let redacted = text;
  for (const secret of unique) {
    redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

export function collectSecretValues(
  ...groups: Array<Record<string, string | null | undefined> | readonly string[] | undefined>
): string[] {
  const values: string[] = [];
  for (const group of groups) {
    if (!group) continue;
    if (Array.isArray(group)) {
      for (const value of group) {
        if (typeof value === "string" && value.length > 0) values.push(value);
      }
      continue;
    }
    for (const value of Object.values(group)) {
      if (typeof value === "string" && value.length > 0) values.push(value);
    }
  }
  return values;
}

export function redactError(error: unknown, secrets: readonly string[]): Error {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = new Error(redactSecrets(message, secrets));
  redacted.name = error instanceof Error ? error.name : "Error";
  return redacted;
}

/** Env values whose names look like credentials. Used when redacting command output. */
export function sensitiveEnvValues(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([key, value]) => value.length >= MIN_REDACT_LENGTH && /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key))
    .map(([, value]) => value);
}
