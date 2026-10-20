import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginEnvironmentSyncResult, PluginSyncOperation } from "@paperclipai/plugin-sdk";
import { REMOTE_CWD } from "./constants.js";

export interface SyncCommandResult {
  exitCode: number;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
}

export interface SyncDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface SyncStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Subset of `@vercel/sandbox` used to copy the Paperclip workspace in and out.
 *
 * `Sandbox.mkDir` creates a single level and returns "No such file or directory"
 * when the parent is missing. Recursive creates go through `mkdir -p` on
 * `runCommand`, which is also what the SDK's `fs.mkdir({ recursive: true })` does.
 */
export interface SyncSandbox {
  writeFiles(files: { path: string; content: Buffer; mode?: number }[]): Promise<void>;
  readFileToBuffer(file: { path: string }): Promise<Buffer | null>;
  runCommand(params: {
    cmd: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
  }): Promise<SyncCommandResult>;
  fs: {
    readdir(dir: string, options: { withFileTypes: true }): Promise<SyncDirent[]>;
    stat(filePath: string): Promise<SyncStat>;
    lstat(filePath: string): Promise<SyncStat>;
  };
}

const FILE_CHUNK = 64;

export function matchExclude(relativePath: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  const normalized = relativePath.split(path.sep).join("/");
  return patterns.some((pattern) => {
    const expression = globToRegExp(pattern);
    return expression.test(normalized) || expression.test(path.posix.basename(normalized));
  });
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
      if (pattern[index + 1] === "/") index += 1;
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += /[|\\{}()[\]^$+?.]/.test(char ?? "") ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`);
}

export function assertAbsolutePosix(value: string, label: string): string {
  if (value.length === 0 || !value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
    throw new Error(`${label} must be an absolute POSIX path without ..`);
  }
  return value;
}

/**
 * Create a sandbox directory and any missing parents.
 *
 * `mkdir -p` is idempotent: an existing directory is success. Calling
 * `Sandbox.mkDir` once per path is not, because that API does not create parents.
 */
export async function ensureRemoteDir(sandbox: SyncSandbox, dir: string, cache?: Set<string>): Promise<void> {
  const normalized = path.posix.normalize(assertAbsolutePosix(dir, "remote directory"));
  if (normalized === "/" || cache?.has(normalized)) return;
  const result = await sandbox.runCommand({
    cmd: "mkdir",
    args: ["-p", normalized],
  });
  if (result.exitCode !== 0) {
    const stderr = await result.stderr().catch(() => "");
    throw new Error(`Failed to create sandbox directory ${normalized}: ${stderr}`.trim());
  }
  cache?.add(normalized);
}

export async function syncIn(sandbox: SyncSandbox, operations: PluginSyncOperation[]): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];
  const createdDirs = new Set<string>();
  for (const operation of operations) {
    let filesTransferred = 0;
    let bytesTransferred = 0;
    for (const mapping of operation.files) {
      const targetPath = assertAbsolutePosix(mapping.targetPath, "sync target");
      if (mapping.kind === "file") {
        const bytes = await readFile(mapping.sourcePath);
        await ensureRemoteDir(sandbox, path.posix.dirname(targetPath), createdDirs);
        await sandbox.writeFiles([{ path: targetPath, content: bytes, mode: mapping.mode }]);
        filesTransferred += 1;
        bytesTransferred += bytes.byteLength;
      } else {
        const copied = await copyHostDirectory(
          sandbox,
          mapping.sourcePath,
          targetPath,
          mapping.exclude,
          mapping.followSymlinks === true,
          mapping.mode,
          createdDirs,
        );
        filesTransferred += copied.files;
        bytesTransferred += copied.bytes;
      }
    }
    for (const command of operation.postUploadCommands ?? []) {
      if (command.cwd) assertAbsolutePosix(command.cwd, "post-upload cwd");
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-c", command.command],
        cwd: command.cwd ?? REMOTE_CWD,
        timeoutMs: command.timeoutMs,
      });
      if (result.exitCode !== 0) {
        const stderr = await result.stderr().catch(() => "");
        throw new Error(`Post-upload command failed with exit ${result.exitCode}: ${stderr}`.trim());
      }
    }
    results.push({ operationId: operation.operationId, filesTransferred, bytesTransferred });
  }
  return { operations: results };
}

async function copyHostDirectory(
  sandbox: SyncSandbox,
  sourceRoot: string,
  targetRoot: string,
  exclude: string[] | undefined,
  followSymlinks: boolean,
  mode: number | undefined,
  createdDirs: Set<string>,
): Promise<{ files: number; bytes: number }> {
  const pending: { relative: string; source: string }[] = [];
  const links: { relative: string; target: string }[] = [];
  async function walk(current: string, relative: string): Promise<void> {
    const entries = await readdir(current);
    for (const name of entries) {
      const nextRelative = relative ? `${relative}/${name}` : name;
      if (matchExclude(nextRelative, exclude)) continue;
      const source = path.join(current, name);
      const linked = await lstat(source);
      if (linked.isSymbolicLink() && !followSymlinks) {
        links.push({ relative: nextRelative, target: await readlink(source) });
        continue;
      }
      const info = linked.isSymbolicLink() ? await stat(source) : linked;
      if (info.isDirectory()) {
        await walk(source, nextRelative);
        continue;
      }
      if (!info.isFile()) continue;
      pending.push({ relative: nextRelative, source });
    }
  }
  await walk(sourceRoot, "");
  await ensureRemoteDir(sandbox, targetRoot, createdDirs);
  let files = 0;
  let bytes = 0;
  for (const link of links) {
    const target = path.posix.join(targetRoot, link.relative.split(path.sep).join("/"));
    await ensureRemoteDir(sandbox, path.posix.dirname(target), createdDirs);
    const result = await sandbox.runCommand({
      cmd: "ln",
      args: ["-sfn", link.target, target],
    });
    if (result.exitCode !== 0) {
      const stderr = await result.stderr().catch(() => "");
      throw new Error(`Failed to preserve symlink ${link.relative}: ${stderr}`.trim());
    }
    files += 1;
  }
  for (let index = 0; index < pending.length; index += FILE_CHUNK) {
    const chunk = pending.slice(index, index + FILE_CHUNK);
    const payload: { path: string; content: Buffer; mode?: number }[] = [];
    for (const file of chunk) {
      const content = await readFile(file.source);
      const target = path.posix.join(targetRoot, file.relative.split(path.sep).join("/"));
      await ensureRemoteDir(sandbox, path.posix.dirname(target), createdDirs);
      payload.push({ path: target, content, mode });
      bytes += content.byteLength;
      files += 1;
    }
    if (payload.length > 0) await sandbox.writeFiles(payload);
  }
  return { files, bytes };
}

export async function syncOut(sandbox: SyncSandbox, operations: PluginSyncOperation[]): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];
  for (const operation of operations) {
    let filesTransferred = 0;
    let bytesTransferred = 0;
    for (const mapping of operation.files) {
      const sourcePath = assertAbsolutePosix(mapping.sourcePath, "sync source");
      if (mapping.kind === "file") {
        const bytes = await sandbox.readFileToBuffer({ path: sourcePath });
        if (!bytes) throw new Error(`Sandbox file not found: ${sourcePath}`);
        await writeHostFile(mapping.targetPath, bytes, mapping.mode);
        filesTransferred += 1;
        bytesTransferred += bytes.byteLength;
      } else {
        const copied = await copySandboxDirectory(
          sandbox,
          sourcePath,
          mapping.targetPath,
          mapping.exclude,
          mapping.followSymlinks === true,
          mapping.mode,
        );
        filesTransferred += copied.files;
        bytesTransferred += copied.bytes;
      }
    }
    results.push({ operationId: operation.operationId, filesTransferred, bytesTransferred });
  }
  return { operations: results };
}

async function copySandboxDirectory(
  sandbox: SyncSandbox,
  sourceRoot: string,
  targetRoot: string,
  exclude: string[] | undefined,
  followSymlinks: boolean,
  mode: number | undefined,
): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  async function walk(current: string, relative: string): Promise<void> {
    const entries = await sandbox.fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (matchExclude(nextRelative, exclude)) continue;
      const source = path.posix.join(current, entry.name);
      if (entry.isSymbolicLink() && !followSymlinks) {
        const result = await sandbox.runCommand({ cmd: "readlink", args: [source] });
        if (result.exitCode !== 0) {
          const stderr = await result.stderr().catch(() => "");
          throw new Error(`Failed to read symlink ${source}: ${stderr}`.trim());
        }
        const linkTarget = (await result.stdout()).trim();
        await writeHostSymlink(path.join(targetRoot, ...nextRelative.split("/")), linkTarget);
        files += 1;
        continue;
      }
      const linked = entry.isSymbolicLink() ? await sandbox.fs.lstat(source) : null;
      const info = linked?.isSymbolicLink() && followSymlinks ? await sandbox.fs.stat(source) : linked ?? entry;
      if (info.isDirectory()) {
        await walk(source, nextRelative);
        continue;
      }
      if (!info.isFile()) continue;
      const content = await sandbox.readFileToBuffer({ path: source });
      if (!content) continue;
      await writeHostFile(path.join(targetRoot, ...nextRelative.split("/")), content, mode);
      files += 1;
      bytes += content.byteLength;
    }
  }
  await walk(sourceRoot, "");
  return { files, bytes };
}

async function writeHostSymlink(targetPath: string, linkTarget: string): Promise<void> {
  // Host mkdir is already recursive. Sandbox copy-back never calls Sandbox.mkDir.
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  await rm(targetPath, { force: true });
  await symlink(linkTarget, targetPath);
}

async function writeHostFile(targetPath: string, content: Buffer, mode: number | undefined): Promise<void> {
  const fileMode = mode ?? 0o600;
  // Recursive on purpose: copy-back targets such as workspace/src/pkg/file are
  // several levels below a directory that does not exist on the host yet.
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    path.dirname(targetPath),
    `.paperclip-upload-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  await writeFile(tempPath, content, { mode: fileMode });
  await rename(tempPath, targetPath);
}
