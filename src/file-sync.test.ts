import { mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { syncIn, syncOut, type SyncSandbox } from "./file-sync.js";

function sandboxWith(files: Map<string, Buffer>, links = new Map<string, string>()): SyncSandbox & { commands: { text: string; cwd?: string }[] } {
  const commands: { text: string; cwd?: string }[] = [];
  return {
    commands,
    mkDir: async () => undefined,
    writeFiles: async (batch) => {
      for (const file of batch) files.set(file.path, Buffer.from(file.content));
    },
    readFileToBuffer: async (file) => files.get(file.path) ?? null,
    runCommand: async (params) => {
      const text = params.args?.join(" ") ?? params.cmd;
      commands.push({ text, cwd: params.cwd });
      if (params.cmd === "readlink") {
        const target = links.get(params.args?.[0] ?? "");
        if (!target) return { exitCode: 1, stdout: async () => "", stderr: async () => "missing" };
        return { exitCode: 0, stdout: async () => `${target}\n`, stderr: async () => "" };
      }
      return { exitCode: 0, stdout: async () => "", stderr: async () => "" };
    },
    fs: {
      readdir: async (dir) => {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const names = new Set<string>();
        for (const filePath of [...files.keys(), ...links.keys()]) {
          if (!filePath.startsWith(prefix)) continue;
          const rest = filePath.slice(prefix.length);
          names.add(rest.split("/")[0] ?? rest);
        }
        return [...names].map((name) => ({
          name,
          isFile: () => files.has(`${prefix}${name}`),
          isDirectory: () => [...files.keys(), ...links.keys()].some((filePath) => filePath.startsWith(`${prefix}${name}/`)),
          isSymbolicLink: () => links.has(`${prefix}${name}`),
        }));
      },
      stat: async () => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }),
      lstat: async () => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }),
    },
  };
}

describe("file sync", () => {
  it("copies a directory in, runs the post-upload command, and copies results out", async () => {
    const host = await mkdtemp(path.join(tmpdir(), "vercel-file-sync-"));
    try {
      await writeFile(path.join(host, "keep.txt"), "keep");
      await writeFile(path.join(host, "skip.log"), "skip");
      await symlink("keep.txt", path.join(host, "alias.txt"));
      const files = new Map<string, Buffer>();
      const sandbox = sandboxWith(files);
      const uploaded = await syncIn(sandbox, [{
        operationId: "up",
        files: [{
          sourcePath: host,
          targetPath: "/vercel/sandbox/paperclip-workspace/src",
          kind: "directory",
          exclude: ["*.log"],
        }],
        postUploadCommands: [{ command: "tar -xf archive.tar", cwd: "/vercel/sandbox/paperclip-workspace" }],
      }]);
      expect(uploaded.operations[0]?.filesTransferred).toBe(2);
      expect(files.get("/vercel/sandbox/paperclip-workspace/src/keep.txt")?.toString()).toBe("keep");
      expect(files.has("/vercel/sandbox/paperclip-workspace/src/skip.log")).toBe(false);
      expect(sandbox.commands.some((command) => command.text.includes("-sfn keep.txt"))).toBe(true);
      const postUpload = sandbox.commands.find((command) => command.text.includes("tar -xf archive.tar"));
      expect(postUpload?.cwd).toBe("/vercel/sandbox/paperclip-workspace");

      files.set("/vercel/sandbox/paperclip-workspace/out/result.txt", Buffer.from("done"));
      const links = new Map<string, string>([
        ["/vercel/sandbox/paperclip-workspace/out/alias.txt", "result.txt"],
      ]);
      const linkedSandbox = sandboxWith(files, links);
      const destination = path.join(host, "out");
      const downloaded = await syncOut(linkedSandbox, [{
        operationId: "down",
        files: [{
          sourcePath: "/vercel/sandbox/paperclip-workspace/out",
          targetPath: destination,
          kind: "directory",
        }],
      }]);
      expect(downloaded.operations[0]?.filesTransferred).toBe(2);
      expect(await readFile(path.join(destination, "result.txt"), "utf8")).toBe("done");
      expect(await readlink(path.join(destination, "alias.txt"))).toBe("result.txt");
    } finally {
      await rm(host, { recursive: true, force: true });
    }
  });

  it("runs a post-upload command from the workspace root when cwd is omitted", async () => {
    const sandbox = sandboxWith(new Map());
    await syncIn(sandbox, [{
      operationId: "cmd",
      files: [],
      postUploadCommands: [{ command: "true" }],
    }]);
    expect(sandbox.commands[0]).toMatchObject({
      text: "-c true",
      cwd: "/vercel/sandbox/paperclip-workspace",
    });
  });

  it("rejects sandbox paths that escape with ..", async () => {
    const sandbox = sandboxWith(new Map());
    await expect(syncOut(sandbox, [{
      operationId: "bad",
      files: [{ sourcePath: "/tmp/../etc/passwd", targetPath: "/tmp/out", kind: "file" }],
    }])).rejects.toThrow(/\.\./);
  });
});
