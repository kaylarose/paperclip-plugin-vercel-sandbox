#!/usr/bin/env node
/**
 * Fails if tracked source looks like it contains a live secret.
 * This is a grep check, not a substitute for a human review of new credentials.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const TEXT_EXT = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".yml",
  ".yaml",
  ".txt",
  ".example",
  ".gitignore",
]);

const PATTERNS = [
  { name: "private-key", re: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/ },
  { name: "aws-access-key", re: /AKIA[0-9A-Z]{16}/ },
  { name: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{10,}/ },
  { name: "openai-key", re: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: "github-token", re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "github-pat", re: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "tailscale-auth-key", re: /tskey-auth-[A-Za-z0-9_-]{10,}/ },
  { name: "vercel-oidc-like", re: /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "slack-token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
];

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
      continue;
    }
    if (entry.name.startsWith(".env") && entry.name !== ".env.example") {
      files.push(full);
      continue;
    }
    const ext = path.extname(entry.name);
    if (TEXT_EXT.has(ext) || entry.name === "Dockerfile" || entry.name.endsWith(".example")) {
      files.push(full);
    }
  }
  return files;
}

const files = await walk(ROOT);
const findings = [];
for (const file of files) {
  const text = await readFile(file, "utf8");
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const pattern of PATTERNS) {
      if (pattern.re.test(line)) {
        findings.push(`${path.relative(ROOT, file)}:${index + 1} matched ${pattern.name}`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error("secrets-hygiene found possible committed secrets:");
  for (const finding of findings) console.error(`  ${finding}`);
  process.exit(1);
}

console.log(`secrets-hygiene checked ${files.length} files`);
