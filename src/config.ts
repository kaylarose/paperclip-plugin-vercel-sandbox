import {
  DEFAULT_IMAGE,
  DEFAULT_RUN_LIMIT_MS,
  DEFAULT_VCPUS,
  HOBBY_SESSION_LIMIT_MS,
  KNOWN_REGIONS,
  MAX_RUN_LIMIT_MS,
  MAX_VCPUS,
  MIN_RUN_LIMIT_MS,
} from "./constants.js";

export interface VercelDriverConfig {
  token: string | null;
  teamId: string | null;
  projectId: string | null;
  image: string;
  vcpus: number;
  region: string | null;
  runLimitMs: number;
  joinTailscale: boolean;
  tailscaleAuthKey: string | null;
  tailscaleTags: string[];
  tailscaleHostname: string | null;
}

export interface ConfigValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  normalizedConfig?: Record<string, unknown>;
  config?: VercelDriverConfig;
}

function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBoolean(value: unknown): boolean {
  return value === true || value === "true";
}

function readLimit(raw: Record<string, unknown>): { value: number | null; error: string | null } {
  const source = raw.runLimitMs !== undefined ? raw.runLimitMs : raw.timeoutMs;
  if (source === undefined || source === null || source === "") {
    return { value: DEFAULT_RUN_LIMIT_MS, error: null };
  }
  const parsed = typeof source === "number" ? source : typeof source === "string" ? Number(source) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return { value: null, error: "runLimitMs must be a number of milliseconds." };
  }
  const value = Math.trunc(parsed);
  if (value > MAX_RUN_LIMIT_MS) {
    return {
      value: null,
      error: `runLimitMs cannot exceed ${MAX_RUN_LIMIT_MS} (60 minutes). Split longer work into smaller tasks or send it to another run target.`,
    };
  }
  if (value < MIN_RUN_LIMIT_MS) {
    return { value: null, error: `runLimitMs must be at least ${MIN_RUN_LIMIT_MS} (1 minute).` };
  }
  return { value, error: null };
}

function readVcpus(value: unknown): { value: number | null; error: string | null } {
  if (value === undefined || value === null || value === "") {
    return { value: DEFAULT_VCPUS, error: null };
  }
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed)) {
    return { value: null, error: "vcpus must be an integer." };
  }
  if (parsed < 1 || parsed > MAX_VCPUS || (parsed !== 1 && parsed % 2 !== 0)) {
    return {
      value: null,
      error: `vcpus must be 1 or an even integer from 2 to ${MAX_VCPUS}. Vercel also caps this by plan (Hobby 4, Pro 8, Enterprise 32).`,
    };
  }
  return { value: parsed, error: null };
}

function readTags(value: unknown): { tags: string[]; error: string | null } {
  const raw = readString(value);
  if (!raw) return { tags: [], error: null };
  const tags = raw.split(",").map((tag) => tag.trim()).filter((tag) => tag.length > 0);
  for (const tag of tags) {
    if (!/^tag:[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(tag)) {
      return { tags: [], error: `Invalid Tailscale tag "${tag}". Expected tag:name.` };
    }
  }
  return { tags, error: null };
}

function readRegion(value: unknown): { region: string | null; error: string | null } {
  const region = readString(value);
  if (!region) return { region: null, error: null };
  if (!/^[a-z][a-z0-9]{1,15}$/.test(region)) {
    return { region: null, error: "region must be a Vercel region id such as iad1, sfo1, or fra1." };
  }
  return { region, error: null };
}

export function parseDriverConfig(raw: Record<string, unknown>): ConfigValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const limit = readLimit(raw);
  if (limit.error) errors.push(limit.error);
  const vcpus = readVcpus(raw.vcpus);
  if (vcpus.error) errors.push(vcpus.error);
  const tags = readTags(raw.tailscaleTags);
  if (tags.error) errors.push(tags.error);
  const region = readRegion(raw.region);
  if (region.error) errors.push(region.error);

  const image = readString(raw.image) ?? DEFAULT_IMAGE;
  if (image.length > 512) errors.push("image is too long.");

  const joinTailscale = readBoolean(raw.joinTailscale);
  const tailscaleAuthKey = readString(raw.tailscaleAuthKey);
  if (joinTailscale && !tailscaleAuthKey) {
    errors.push("joinTailscale requires tailscaleAuthKey (a Paperclip secret reference).");
  }
  if (joinTailscale && tags.tags.length === 0 && !tags.error) {
    errors.push("joinTailscale requires tailscaleTags (for example tag:paperclip) so the node is tagged.");
  }
  if (raw.reuseLease === true) {
    errors.push(
      "reuseLease is not supported. Each run gets a fresh sandbox that is stopped on success, failure, cancel, and timeout.",
    );
  }

  const runLimitMs = limit.value ?? DEFAULT_RUN_LIMIT_MS;
  if (limit.value !== null && runLimitMs > HOBBY_SESSION_LIMIT_MS) {
    warnings.push(
      "runLimitMs above 45 minutes requires a Vercel Pro or Enterprise plan. Hobby sessions are capped at 45 minutes by Vercel; set runLimitMs to 2700000 or less on Hobby.",
    );
  }
  if (region.region && !KNOWN_REGIONS.includes(region.region as (typeof KNOWN_REGIONS)[number])) {
    warnings.push(
      `region "${region.region}" is not in the documented Vercel Sandbox region list. The SDK accepts other region ids, and create will fail if Vercel rejects it.`,
    );
  }

  if (errors.length > 0 || limit.value === null || vcpus.value === null) {
    return { ok: false, errors, warnings };
  }

  const config: VercelDriverConfig = {
    token: readString(raw.token),
    teamId: readString(raw.teamId),
    projectId: readString(raw.projectId),
    image,
    vcpus: vcpus.value,
    region: region.region,
    runLimitMs,
    joinTailscale,
    tailscaleAuthKey,
    tailscaleTags: tags.tags,
    tailscaleHostname: readString(raw.tailscaleHostname),
  };

  return {
    ok: true,
    errors,
    warnings,
    config,
    normalizedConfig: {
      token: config.token,
      teamId: config.teamId,
      projectId: config.projectId,
      image: config.image,
      vcpus: config.vcpus,
      region: config.region,
      runLimitMs: config.runLimitMs,
      // Paperclip's plugin RPC budget reads timeoutMs. Keep it equal to the hard run limit.
      timeoutMs: config.runLimitMs,
      joinTailscale: config.joinTailscale,
      tailscaleAuthKey: config.tailscaleAuthKey,
      tailscaleTags: config.tailscaleTags.join(","),
      tailscaleHostname: config.tailscaleHostname,
      reuseLease: false,
    },
  };
}

export function requireRuntimeConfig(raw: Record<string, unknown>): VercelDriverConfig {
  const parsed = parseDriverConfig(raw);
  if (!parsed.ok || !parsed.config) {
    throw new Error(parsed.errors[0] ?? "Invalid Vercel sandbox configuration.");
  }
  if (!parsed.config.token || !parsed.config.teamId || !parsed.config.projectId) {
    throw new Error(
      "Vercel sandbox environments require token, teamId, and projectId. Store them as Paperclip secrets on the environment. token accepts a Vercel access token or a VERCEL_OIDC_TOKEN; the SDK uses that value as Credentials.token together with teamId and projectId.",
    );
  }
  return parsed.config;
}
