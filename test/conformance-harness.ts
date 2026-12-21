// The platform's Intelligence Adapter Contract v1 conformance harness, run on captured requests and answers. Shared by the
// opt-in tests that judge what the adapter answers (contract-conformance.test.ts and context-failure-injection.test.ts).
// It lives here and not in a test file because importing a test file would register its tests a second time.
//
// A capture is a request and the decoded body of its answer. The captures are written as harness fixtures
// (valid/resolve-request-<case>.json and valid/resolve-response-<case>.json, with an empty invalid/) into a temporary
// folder, the harness CLI runs once on that folder, and the folder is removed afterwards unless the harness failed a
// capture (so the failing files can be read) or KEEP_CONTRACT_CAPTURE is set. Every name in a capture is fictional.
//
// With an empty invalid/ the harness also reports each entry of its own expected-failures list as having no fixture, so
// the CLI exits 1 by design; the JSON report is read and the captured valid/ fixtures alone are judged.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The platform checkout's baseline/intent folder; the opt-in tests run only when it is set. */
export const INTENT_DIR = process.env.IM_INTENT_DIR;
/** The `skip` option of an opt-in describe or test. */
export const HARNESS_SKIP: string | false = INTENT_DIR === undefined ? "set IM_INTENT_DIR, or run scripts/check-contract.sh" : false;

/** One request and the decoded body of the answer to it. `name` is the harness case: lowercase kebab-case. */
export interface Capture {
  name: string;
  request: unknown;
  /** The answer's body as text, as the adapter sent it (gunzipped when it was gzip). */
  response: string;
}

export interface HarnessResult {
  file: string;
  outcome: "PASS" | "FAIL";
  violations: Array<{ rule: string; path: string; keyword?: string }>;
  problem?: string;
}

export interface Judged {
  /** The harness's verdict for each captured file, `valid/resolve-<kind>-<name>.json`. */
  results: HarnessResult[];
  /** One line for each captured file the harness did not pass: the file, then its problem or its rules and paths. */
  failures: string[];
  /** The folder of the fixtures; kept only when `failures` is not empty (or KEEP_CONTRACT_CAPTURE is set). */
  dir: string;
}

function runCli(cli: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [cli, ...args], { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      done({ code, stdout, stderr });
    });
  });
}

/**
 * Runs the harness once on these captures and returns its verdict for each. Fails the test when the harness cannot run,
 * refuses its input, or judges a different set of files than was written. `keepOnFailure` false removes the folder even
 * when a capture fails, for a check that expects the harness to fail one.
 */
export async function judge(captures: readonly Capture[], keepOnFailure = true): Promise<Judged> {
  assert.ok(INTENT_DIR !== undefined, "IM_INTENT_DIR names the platform checkout's baseline/intent folder");
  const intent = resolve(INTENT_DIR);
  const harness = join(intent, "contracts/conformance/intelligence-adapter/v1");
  const cli = join(harness, "src/cli.ts");
  const schemas = join(intent, "contracts/schemas/intelligence-adapter/v1");
  assert.ok(existsSync(cli), `no harness CLI at ${cli}`);
  assert.ok(existsSync(join(harness, "node_modules", "ajv")), `the harness needs its dependencies: npm ci in ${harness}`);

  const dir = await mkdtemp(join(tmpdir(), "vlm-kp-adaptor-contract-"));
  let keep = process.env.KEEP_CONTRACT_CAPTURE !== undefined;
  try {
    const valid = join(dir, "valid");
    await mkdir(valid);
    await mkdir(join(dir, "invalid"));
    const written: string[] = [];
    for (const { name, request, response } of captures) {
      const requestFile = `resolve-request-${name}.json`;
      const responseFile = `resolve-response-${name}.json`;
      await writeFile(join(valid, requestFile), JSON.stringify(request));
      await writeFile(join(valid, responseFile), response);
      written.push(requestFile, responseFile);
    }

    const run = await runCli(cli, ["--schemas", schemas, "--examples", dir, "--format", "json"], harness);
    assert.notEqual(run.code, 2, `the harness refused its input: ${run.stderr}`);
    assert.equal(run.stderr, "");
    const results = (JSON.parse(run.stdout) as { results: HarnessResult[] }).results;

    const captured = results.filter((r) => r.file.startsWith("valid/"));
    assert.deepEqual(captured.map((r) => r.file).sort(), written.map((f) => `valid/${f}`).sort());
    const failures = captured
      .filter((r) => r.outcome !== "PASS")
      .map((r) => `${r.file}: ${[r.problem ?? "", ...r.violations.map((v) => `${v.rule} at ${v.path}`)].filter(Boolean).join("; ")}`);
    if (failures.length > 0 && keepOnFailure) keep = true;

    // the only other lines are the harness's own expected failures, which have no fixture in an empty invalid/
    const other = results.filter((r) => !r.file.startsWith("valid/") && r.problem !== "the expected failure has no fixture");
    assert.deepEqual(other, []);
    return { results: captured, failures, dir };
  } finally {
    if (!keep) await rm(dir, { recursive: true, force: true });
  }
}

/** Requires every capture to pass the harness; the folder is kept, and named in the failure, when one does not. */
export async function assertPassesHarness(captures: readonly Capture[]): Promise<void> {
  const judged = await judge(captures);
  assert.deepEqual(judged.failures, [], `fixtures kept in ${judged.dir}`);
}
