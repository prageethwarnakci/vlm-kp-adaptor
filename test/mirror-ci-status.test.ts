// scripts/post-mirror-ci-status.sh: the state it posts for each combination of job results. A `gh` stub on the PATH
// records the call, so nothing reaches the network. The source commit comes only from the checked-out snapshot's
// message (`Source-Commit: <40 hex>`), never from the environment.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { STATUS_SCRIPT, baseEnv, git, removeDir, run, tempDir, writeFiles } from "./mirror-helpers.ts";

const SOURCE_SHA = "0123456789abcdef0123456789abcdef01234567";

let root = "";
let snapshot = "";
let calls = "";

beforeEach(() => {
  root = tempDir("mirror-status");
  snapshot = join(root, "snapshot");
  calls = join(root, "gh-call.txt");
  writeFiles(join(root, "bin"), { gh: '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$GH_CALL_FILE"\n' });
  chmodSync(join(root, "bin", "gh"), 0o755);
  commitSnapshot(`Snapshot for CI\n\nSource-Commit: ${SOURCE_SHA}\n`);
});

afterEach(() => removeDir(root));

function commitSnapshot(message: string): void {
  writeFiles(snapshot, { "file.txt": "x\n" });
  if (!existsSync(join(snapshot, ".git"))) git(snapshot, "init", "-q", "-b", "main");
  git(snapshot, "add", "-A");
  git(snapshot, "commit", "-q", "--allow-empty", "-m", message);
}

interface Result {
  status: number | null;
  stderr: string;
  call: string[];
}

function post(mode: string, env: Record<string, string> = {}): Result {
  const result = run("bash", [STATUS_SCRIPT, mode], {
    cwd: snapshot,
    env: baseEnv({
      PATH: `${join(root, "bin")}:${process.env["PATH"] ?? ""}`,
      GH_CALL_FILE: calls,
      GH_TOKEN: "token-for-the-stub",
      SOURCE_REPO: "owner/source",
      RUN_URL: "https://example.com/run/1",
      ...env,
    }),
  });
  const call = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
  return { status: result.status, stderr: result.stderr, call };
}

const field = (call: string[], name: string): string | undefined =>
  call.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

describe("post-mirror-ci-status.sh", () => {
  it("posts pending to the commit named in the snapshot message, as mirror-ci", () => {
    const result = post("pending");

    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.call.includes(`repos/owner/source/statuses/${SOURCE_SHA}`));
    assert.equal(field(result.call, "state"), "pending");
    assert.equal(field(result.call, "context"), "mirror-ci");
    assert.equal(field(result.call, "target_url"), "https://example.com/run/1");
  });

  const finals: Array<[string, string, string, string]> = [
    ["both succeeded", "success", "success", "success"],
    ["check failed", "failure", "success", "failure"],
    ["chart-lint failed", "success", "failure", "failure"],
    ["one failed next to a cancelled one", "cancelled", "failure", "failure"],
    ["one cancelled", "success", "cancelled", "error"],
    ["one skipped", "skipped", "success", "error"],
    ["one not reported", "success", "", "error"],
    ["none reported", "", "", "error"],
    ["an unknown word", "success", "weird", "error"],
  ];
  for (const [label, check, chart, expected] of finals) {
    it(`final: ${label} gives ${expected}`, () => {
      const result = post("final", { RESULT_CHECK: check, RESULT_CHART: chart });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(field(result.call, "state"), expected);
    });
  }

  it("refuses a snapshot with no Source-Commit line, or two, or a short hash", () => {
    for (const message of ["Snapshot for CI\n", `Source-Commit: ${SOURCE_SHA}\nSource-Commit: ${SOURCE_SHA}\n`, "Source-Commit: abc123\n"]) {
      commitSnapshot(message);
      const result = post("pending");
      assert.notEqual(result.status, 0, `accepted: ${message}`);
      assert.deepEqual(result.call, []);
    }
  });

  it("refuses a SOURCE_REPO that is not owner/name, a missing token, and an unknown mode", () => {
    for (const bad of ["owner", "owner/name/extra", "../name", "owner/..", "owner/na me"]) {
      assert.notEqual(post("pending", { SOURCE_REPO: bad }).status, 0, `accepted SOURCE_REPO ${bad}`);
    }
    assert.notEqual(post("pending", { GH_TOKEN: "" }).status, 0);
    assert.notEqual(post("sideways").status, 0);
    assert.deepEqual(post("sideways").call, []);
  });
});
