// CR-007: the local deploy publishes the Episteme trust bundle in a ConfigMap, which is for public material only.
// scripts/extract-ca-certs.sh <in.pem> writes only the CERTIFICATE blocks of the file to stdout. A file that holds any
// other PEM block (a private key of any kind) or no certificate at all makes it exit non-zero with a message on stderr,
// nothing on stdout, and no key material in either.
// The PEM files are generated with openssl into a temporary folder outside the repository and removed afterwards.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "extract-ca-certs.sh");
const onPath = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
const missing = ["bash", "openssl"].filter((command) => !onPath(command));

/** Every PEM block of a text, whole, in order. */
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;
const blocksOf = (text: string): string[] => [...text.matchAll(PEM_BLOCK)].map((m) => m[0].trim());
/** The base64 lines inside a PEM block: the material that must never be echoed. */
const bodyLines = (pem: string): string[] => pem.split("\n").filter((line) => line.length > 0 && !line.startsWith("-----"));
/** The block's BEGIN and END markers with four dashes each side instead of five. */
const fourDash = (pem: string): string => pem.replace(/-----(BEGIN|END) ([A-Z0-9 ]+)-----/g, "----$1 $2----");
/** The block's BEGIN and END markers in lower case. */
const lowerMarkers = (pem: string): string => pem.replace(/-----(BEGIN|END) ([A-Z0-9 ]+)-----/g, (marker) => marker.toLowerCase());

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(...args: string[]): Run {
  assert.ok(existsSync(SCRIPT), "scripts/extract-ca-certs.sh exists");
  assert.doesNotThrow(() => accessSync(SCRIPT, constants.X_OK), "scripts/extract-ca-certs.sh is executable");
  const result = spawnSync(SCRIPT, args, { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("CR-007: scripts/extract-ca-certs.sh keeps only public certificates", { skip: missing.length > 0 ? `needs ${missing.join(" and ")} on PATH` : false }, () => {
  let dir = "";
  const files: Record<string, string> = {};
  let cert = "";
  let cert2 = "";
  let key = "";
  let ecKey = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "vlm-kp-adaptor-ca-"));
    const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
    for (const n of ["1", "2"]) {
      openssl(
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
        "-subj", `/CN=extract-test-ca-${n}`, "-keyout", `key${n}.pem`, "-out", `cert${n}.pem`,
      );
    }
    openssl("ec", "-in", "key1.pem", "-out", "eckey1.pem");
    cert = await readFile(join(dir, "cert1.pem"), "utf8");
    cert2 = await readFile(join(dir, "cert2.pem"), "utf8");
    key = await readFile(join(dir, "key1.pem"), "utf8");
    ecKey = await readFile(join(dir, "eckey1.pem"), "utf8");
    assert.match(key, /-----BEGIN PRIVATE KEY-----/, "the generated key is a PKCS#8 PRIVATE KEY");
    assert.match(ecKey, /-----BEGIN EC PRIVATE KEY-----/, "the converted key is an EC PRIVATE KEY");

    const fixtures: Record<string, string> = {
      "cert-only.pem": cert,
      "bundle.pem": `# extract-test-ca-1\n${cert}\nsubject=CN=extract-test-ca-2\n${cert2}`,
      "cert-and-key.pem": `${cert}${key}`,
      "ec-key-and-cert.pem": `${ecKey}${cert}`,
      "key-only.pem": key,
      "not-pem.txt": "this is not a certificate\n",
      "empty.pem": "",
      // round 5: lines that look like PEM markers but are not exact certificate markers
      "cert-and-four-dash-key.pem": `${cert}${fourDash(key)}`,
      "cert-and-trailing-junk-key.pem": `${cert}${key.replace("-----BEGIN PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----X")}`,
      "cert-and-lowercase-cert.pem": `${cert}${lowerMarkers(cert2)}`,
      "cert-and-lowercase-cert-holding-key.pem": `${cert}-----begin certificate-----\n${bodyLines(key).join("\n")}\n-----end certificate-----\n`,
    };
    assert.match(fixtures["cert-and-four-dash-key.pem"] ?? "", /^----BEGIN PRIVATE KEY----$/m, "the four-dash fixture has a four-dash BEGIN line");
    assert.doesNotMatch(fixtures["cert-and-four-dash-key.pem"] ?? "", /-----BEGIN PRIVATE KEY/, "the four-dash fixture has no exact key marker");
    assert.match(fixtures["cert-and-trailing-junk-key.pem"] ?? "", /^-----BEGIN PRIVATE KEY-----X$/m, "the trailing-junk fixture has the marker line");
    assert.match(fixtures["cert-and-lowercase-cert.pem"] ?? "", /^-----begin certificate-----$/m, "the lowercase fixture has a lowercase BEGIN line");
    for (const [name, content] of Object.entries(fixtures)) {
      files[name] = join(dir, name);
      await writeFile(files[name], content, { mode: 0o600 });
    }
  });

  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const file = (name: string): string => files[name] ?? assert.fail(`no fixture ${name}`);

  /** Non-zero, a message on stderr, nothing on stdout, and none of the keys' material anywhere. */
  function assertRejected(result: Run, label: string): void {
    assert.notEqual(result.status, 0, `${label}: exits non-zero`);
    assert.notEqual(result.status, null, `${label}: exits, rather than being killed`);
    assert.ok(result.stderr.trim().length > 0, `${label}: says why on stderr`);
    assert.equal(result.stdout, "", `${label}: writes nothing to stdout`);
    for (const pem of [key, ecKey]) {
      for (const line of bodyLines(pem)) {
        assert.ok(!result.stderr.includes(line), `${label}: the message never quotes key material`);
      }
    }
  }

  it("a self-signed certificate only: exit 0 and exactly that certificate block on stdout", () => {
    const result = run(file("cert-only.pem"));
    assert.equal(result.status, 0, `exit status; stderr: ${result.stderr}`);
    assert.deepEqual(blocksOf(result.stdout), blocksOf(cert), "stdout holds the certificate block");
    assert.equal(result.stdout.replace(PEM_BLOCK, "").trim(), "", "stdout holds nothing but certificate blocks");
    const subject = execFileSync("openssl", ["x509", "-noout", "-subject"], { input: result.stdout, encoding: "utf8" });
    assert.match(subject, /extract-test-ca-1/, "stdout parses as the certificate");
  });

  it("a bundle of two certificates with text between them: both blocks in order, and none of the text", () => {
    const result = run(file("bundle.pem"));
    assert.equal(result.status, 0, `exit status; stderr: ${result.stderr}`);
    assert.deepEqual(blocksOf(result.stdout), [...blocksOf(cert), ...blocksOf(cert2)], "both certificate blocks, in order");
    assert.equal(result.stdout.replace(PEM_BLOCK, "").trim(), "", "stdout holds nothing but certificate blocks");
  });

  it("a certificate plus a PRIVATE KEY: rejected without echoing the key", () => {
    assertRejected(run(file("cert-and-key.pem")), "certificate and PRIVATE KEY");
  });

  it("an EC PRIVATE KEY before a certificate: rejected without echoing the key", () => {
    assertRejected(run(file("ec-key-and-cert.pem")), "EC PRIVATE KEY and certificate");
  });

  it("a private key only: rejected without echoing the key", () => {
    assertRejected(run(file("key-only.pem")), "PRIVATE KEY only");
  });

  it("a file that is not PEM: rejected, since it holds no certificate", () => {
    assertRejected(run(file("not-pem.txt")), "not PEM");
  });

  it("an empty file: rejected, since it holds no certificate", () => {
    assertRejected(run(file("empty.pem")), "empty file");
  });

  it("no file named: rejected with a usage message", () => {
    assertRejected(run(), "no argument");
  });

  // Round 5 (CR-007, pass 3): outside a certificate block, a line that looks like a PEM marker (dashes with BEGIN or
  // END, in any case) but is not an exact certificate marker is rejected, not dropped.
  it("a certificate then a private key whose markers have four dashes (----BEGIN PRIVATE KEY----): rejected without echoing the key", () => {
    assertRejected(run(file("cert-and-four-dash-key.pem")), "certificate and four-dash PRIVATE KEY");
  });

  it("a certificate then a line -----BEGIN PRIVATE KEY-----X (trailing junk): rejected without echoing the key", () => {
    assertRejected(run(file("cert-and-trailing-junk-key.pem")), "certificate and trailing-junk PRIVATE KEY marker");
  });

  it("a certificate then a lowercase -----begin certificate----- block: rejected", () => {
    assertRejected(run(file("cert-and-lowercase-cert.pem")), "certificate and lowercase certificate block");
  });

  it("a certificate then a lowercase -----begin certificate----- block holding a key's base64: rejected without echoing the key", () => {
    assertRejected(run(file("cert-and-lowercase-cert-holding-key.pem")), "certificate and lowercase block holding key material");
  });
});
