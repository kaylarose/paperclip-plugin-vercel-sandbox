/** Hard ceiling for one sandbox run. Operators can configure a lower limit, never a higher one. */
export const MAX_RUN_LIMIT_MS = 60 * 60 * 1000;

/** Default run limit. Same as the maximum: one hour, then the sandbox is stopped. */
export const DEFAULT_RUN_LIMIT_MS = MAX_RUN_LIMIT_MS;

/** Practical floor so a run can boot and execute at least one short command. */
export const MIN_RUN_LIMIT_MS = 60 * 1000;

/**
 * Hobby plan session cap. Vercel rejects or kills a longer session on Hobby.
 * Pro and Enterprise allow much longer sessions; this plugin still refuses them.
 */
export const HOBBY_SESSION_LIMIT_MS = 45 * 60 * 1000;

export const DEFAULT_VCPUS = 2;
export const MAX_VCPUS = 32;
export const DEFAULT_IMAGE = "vercel/sandbox/universal";

/** Shared by file methods and commands. Vercel file APIs are rooted at /vercel/sandbox. */
export const REMOTE_CWD = "/vercel/sandbox/paperclip-workspace";

export const PLUGIN_ID = "paperclip.vercel-sandbox-provider";
export const PLUGIN_VERSION = "0.1.0";
export const DRIVER_KEY = "vercel";

export const KNOWN_REGIONS = [
  "iad1",
  "sfo1",
  "cle1",
  "cdg1",
  "fra1",
  "arn1",
  "sin1",
  "pdx1",
  "lhr1",
  "icn1",
  "bom1",
  "cpt1",
  "dub1",
  "gru1",
  "hkg1",
  "syd1",
  "yul1",
  "hnd1",
  "kix1",
] as const;
