// Shared by the CI-mirror tests: real git in temporary folders, no network and no token.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PUBLISHER = join(ROOT, "scripts", "mirror-to-ci-repo.sh");
export const STATUS_SCRIPT = join(ROOT, "scripts", "post-mirror-ci-status.sh");
export const RULES_DIR = join(ROOT, "scripts", "mirror-rules");

/** The environment the scripts run in: a PATH and a home, and none of the git settings of the machine running the tests. */
export function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...extra,
  };
}

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Run {
  const result = spawnSync(command, args, { cwd: options.cwd, env: options.env ?? baseEnv(), encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Runs git in a folder and returns its trimmed output; a failure throws with git's message. */
export function git(cwd: string, ...args: string[]): string {
  const result = run("git", args, { cwd });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

export const tempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), `${prefix}-`));
export const removeDir = (dir: string): void => rmSync(dir, { recursive: true, force: true });

/** Writes files (relative path to text) under a folder, creating the folders between. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

/**
 * A source repository: `main` first with its files, then every other branch cut from main with its own files
 * written on top. Each branch gets one commit. The checkout is left on main.
 */
export function makeSource(dir: string, branches: Record<string, Record<string, string>>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  const names = Object.keys(branches);
  const first = names.includes("main") ? "main" : (names[0] ?? "main");
  const commit = (message: string): void => {
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
  };
  writeFiles(dir, branches[first] ?? {});
  if (first !== "main") git(dir, "checkout", "-q", "-b", first);
  commit(`initial ${first}`);
  for (const name of names.filter((n) => n !== first)) {
    git(dir, "checkout", "-q", "-b", name, first);
    writeFiles(dir, branches[name] ?? {});
    commit(`work on ${name}`);
  }
  git(dir, "checkout", "-q", first);
}

/** An empty bare repository to publish into. */
export function makeBareMirror(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main");
}
