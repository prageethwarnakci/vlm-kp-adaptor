import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ResultCache } from "../src/cache.ts";
import { loadConfig } from "../src/config.ts";
import { Limiter } from "../src/limiter.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("ResultCache", () => {
  it("serves a repeat from memory until it expires", async () => {
    let clock = 0;
    const cache = new ResultCache<number>(1000, 10, () => clock);
    let loads = 0;
    const load = async () => ++loads;
    assert.deepEqual(await cache.get("k", load), { value: 1, hit: false });
    assert.deepEqual(await cache.get("k", load), { value: 1, hit: true });
    clock = 1001;
    assert.deepEqual(await cache.get("k", load), { value: 2, hit: false });
  });

  it("makes two simultaneous callers share one build", async () => {
    const cache = new ResultCache<string>(1000);
    let loads = 0;
    const load = async () => {
      loads++;
      await sleep(20);
      return "done";
    };
    const [a, b] = await Promise.all([cache.get("k", load), cache.get("k", load)]);
    assert.equal(loads, 1);
    assert.equal(a.value, "done");
    assert.equal(b.value, "done");
    assert.equal(b.hit, true);
  });

  it("never caches a failure, and a later call tries again", async () => {
    const cache = new ResultCache<number>(1000);
    let n = 0;
    const flaky = async () => {
      if (++n === 1) throw new Error("boom");
      return n;
    };
    await assert.rejects(cache.get("k", flaky), /boom/);
    assert.deepEqual(await cache.get("k", flaky), { value: 2, hit: false });
  });

  it("drops the oldest entry past its size cap", async () => {
    const cache = new ResultCache<number>(1000, 2);
    for (const key of ["a", "b", "c"]) await cache.get(key, async () => 1);
    assert.equal((await cache.get("a", async () => 2)).hit, false, "a was evicted");
    assert.equal((await cache.get("c", async () => 3)).hit, true);
  });

  it("with a zero TTL it caches nothing", async () => {
    const cache = new ResultCache<number>(0);
    let n = 0;
    await cache.get("k", async () => ++n);
    assert.equal((await cache.get("k", async () => ++n)).hit, false);
  });
});

describe("Limiter", () => {
  it("never runs more than the allowed number at once", async () => {
    const limiter = new Limiter(2, 0);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        limiter.run(async () => {
          peak = Math.max(peak, ++active);
          await sleep(10);
          active--;
        }),
      ),
    );
    assert.equal(peak, 2);
  });

  it("spaces call starts by the minimum interval", async () => {
    const limiter = new Limiter(4, 40);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 4 }, () => limiter.run(async () => void starts.push(Date.now()))));
    starts.sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) {
      assert.ok((starts[i] ?? 0) - (starts[i - 1] ?? 0) >= 30, "starts are at least about 40 ms apart");
    }
  });

  it("releases its slot when a call throws", async () => {
    const limiter = new Limiter(1, 0);
    await assert.rejects(limiter.run(async () => Promise.reject(new Error("x"))), /x/);
    assert.equal(await limiter.run(async () => "still works"), "still works");
  });

  it("rejects a nonsense limit", () => {
    assert.throws(() => new Limiter(0, 0), RangeError);
  });
});

describe("loadConfig", () => {
  const good = { EPISTEME_API_KEY: "k", EPISTEME_BASE: "https://h.example/api/v1/knowledge" };

  it("reads the required settings and applies defaults", () => {
    const c = loadConfig(good);
    assert.equal(c.episteme.ontologyId, "1000053");
    assert.equal(c.episteme.maxConcurrent, 2);
    assert.equal(c.port, 8080);
    assert.equal(c.cacheTtlMs, 600_000);
    assert.equal(c.adapterToken, undefined);
  });

  it("with no MAX_RESPONSE_BYTES the decoded answer cap defaults to 4 MiB, 4,194,304 bytes", () => {
    assert.equal(loadConfig(good).limits.maxResponseBytes, 4_194_304);
    assert.equal(loadConfig({ ...good, MAX_RESPONSE_BYTES: "" }).limits.maxResponseBytes, 4_194_304, "an empty value is no value");
  });

  // The allowed range of MAX_RESPONSE_BYTES, 16,384 to 67,108,864, is not changed by the 4 MiB default.
  it("accepts a MAX_RESPONSE_BYTES from 16,384 to 67,108,864 as given", () => {
    for (const value of [16_384, 1_048_576, 4_194_304, 67_108_864]) {
      assert.equal(loadConfig({ ...good, MAX_RESPONSE_BYTES: String(value) }).limits.maxResponseBytes, value);
    }
  });

  for (const value of ["16383", "67108865", "0", "-1", "4 MiB", "4194304.5", "abc"]) {
    it(`rejects MAX_RESPONSE_BYTES=${value}, naming the setting and the range 16384 to 67108864`, () => {
      assert.throws(
        () => loadConfig({ ...good, MAX_RESPONSE_BYTES: value }),
        (err: Error) => {
          assert.match(err.message, /MAX_RESPONSE_BYTES must be a whole number from 16384 to 67108864/);
          return true;
        },
      );
    });
  }

  it("names every missing or bad setting in one error", () => {
    assert.throws(() => loadConfig({ PORT: "99999", EPISTEME_BASE: "not a url" }), (err: Error) => {
      assert.match(err.message, /EPISTEME_API_KEY is required/);
      assert.match(err.message, /EPISTEME_BASE must be a full URL/);
      assert.match(err.message, /PORT must be a whole number/);
      return true;
    });
  });

  it("never puts the key into an error message", () => {
    assert.throws(() => loadConfig({ EPISTEME_API_KEY: "kpi_secret_value", EPISTEME_BASE: "nope" }), (err: Error) => !err.message.includes("kpi_secret_value"));
  });

  // CR-008: the client sends X-API-Key on every call, so a plaintext base would put the key on the network. There is no
  // plaintext exception: the tests reach Episteme through the in-memory fake, never through EPISTEME_BASE.
  for (const base of [
    "http://h.example/api/v1/knowledge",
    "HTTP://h.example/api/v1/knowledge",
    "http://127.0.0.1:8080/api/v1/knowledge",
    "ftp://h.example/api/v1/knowledge",
    "ws://h.example/api/v1/knowledge",
    "file:///etc/hosts",
  ]) {
    it(`rejects the non-https EPISTEME_BASE ${base}, naming the setting and never the key`, () => {
      assert.throws(
        () => loadConfig({ EPISTEME_API_KEY: "kpi_secret_value", EPISTEME_BASE: base }),
        (err: Error) => {
          assert.match(err.message, /EPISTEME_BASE/, `the error names the setting: ${err.message}`);
          assert.match(err.message, /https/, `the error says https is required: ${err.message}`);
          assert.ok(!err.message.includes("kpi_secret_value"), "the error never carries the key");
          return true;
        },
        `${base} is rejected`,
      );
    });
  }

  it("loads an https EPISTEME_BASE as given", () => {
    const base = "https://h.example:8443/api/v1/knowledge";
    assert.equal(loadConfig({ ...good, EPISTEME_BASE: base }).episteme.baseUrl, base);
  });

  it("accepts an optional bearer token and cache setting", () => {
    const c = loadConfig({ ...good, ADAPTER_TOKEN: " t ", CACHE_TTL_SECONDS: "0" });
    assert.equal(c.adapterToken, "t");
    assert.equal(c.cacheTtlMs, 0);
  });
});
