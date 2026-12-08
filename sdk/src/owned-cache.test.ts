import { describe, expect, it, vi } from "vitest";
import { bytes32Word, isRecord, quantity } from "./abi.js";
import { parseNetworkConfig } from "./config.js";
import { listOwnedNames, LOG_CACHE_MAX_AGE_MS, LOG_TAIL_BLOCKS, OwnedLogCache } from "./owned.js";
import { registrationName } from "./registration.js";
import { ACCOUNT, config, MockChain, OTHER } from "./__tests__/mockProvider.js";

/** A mock chain whose log queries honour the requested block range and whose head can move. */
class RangedChain extends MockChain {
  head = 100_000n;
  finalizedLag: bigint | null = 22n;
  rangeLimit = 2000n;
  stamped = new Map<unknown, bigint>();
  getLogsCalls: { from: bigint; to: bigint }[] = [];
  failLogsAfter = Infinity;
  /** Held by the next qrl_getLogs request until released. */
  gate: Promise<void> | null = null;
  /** Runs when a qrl_getBlockByNumber request arrives. */
  onFinalized: (() => void) | null = null;
  /** Calls to qrl_chainId beyond this many are refused. */
  chainIdBudget = Infinity;
  sequence: string[] = [];
  add(name: string, owner: string, block: bigint): void {
    this.seed(name, owner);
    const log = this.logs[this.logs.length - 1];
    this.stamped.set(log, block);
  }
  private at(entry: unknown): bigint {
    return this.stamped.get(entry) ?? 20n;
  }
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_chainId") {
      if (this.chainIdBudget-- <= 0) return Promise.reject(new Error("Select chain 1"));
    }
    if (args.method === "qrl_blockNumber") {
      this.calls.push(args);
      return Promise.resolve(`0x${this.head.toString(16)}`);
    }
    if (args.method === "qrl_getBlockByNumber") {
      this.calls.push(args);
      this.sequence.push("finalized");
      this.onFinalized?.();
      if (this.finalizedLag === null) return Promise.reject(new Error("invalid block tag"));
      return Promise.resolve({ number: `0x${(this.head - this.finalizedLag).toString(16)}` });
    }
    if (args.method === "qrl_getLogs") {
      const filter = args.params?.[0];
      if (!isRecord(filter)) throw new Error("Invalid log filter");
      const from = quantity(filter.fromBlock);
      const to = quantity(filter.toBlock);
      this.getLogsCalls.push({ from, to });
      this.sequence.push("logs");
      const gate = this.gate;
      this.gate = null;
      if (gate) return gate.then(() => this.request(args));
      if (this.getLogsCalls.length > this.failLogsAfter)
        return Promise.reject(new Error("node down"));
      if (to - from + 1n > this.rangeLimit)
        return Promise.reject(
          Object.assign(new Error("block range exceeds maximum"), { code: -32602 }),
        );
      return super.request(args).then((logs) =>
        (Array.isArray(logs) ? logs : []).flatMap((entry: unknown) => {
          if (!isRecord(entry)) return [];
          const source = [...this.logs, ...this.nameLogs].find(
            (item) => isRecord(item) && item.logIndex === entry.logIndex,
          );
          const block = this.at(source);
          return block >= from && block <= to
            ? [{ ...entry, blockNumber: `0x${block.toString(16)}` }]
            : [];
        }),
      );
    }
    return super.request(args);
  }
}

const list = (chain: RangedChain, cache?: OwnedLogCache, signal?: AbortSignal) =>
  listOwnedNames(ACCOUNT, { config, provider: chain }, [], signal, cache ? { cache } : {});
const names = async (chain: RangedChain, cache?: OwnedLogCache) =>
  (await list(chain, cache)).map((item) => item.name ?? item.node);

describe("incremental owned-name scan", () => {
  it("reads only the unstable tail on a second call and equals a full scan", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const firstPass = chain.getLogsCalls.length;
    expect(firstPass).toBeGreaterThan(100);
    chain.getLogsCalls = [];
    chain.head += 5n;
    chain.add("bobby", ACCOUNT, chain.head - 2n);
    const cached = await list(chain, cache);
    expect(chain.getLogsCalls.length).toBe(3);
    expect(chain.getLogsCalls.every((call) => call.from > 99_000n)).toBe(true);
    expect(cached).toEqual(await list(chain));
    expect(cached).toHaveLength(2);
  });

  it("picks up a log replaced inside the tail", async () => {
    const chain = new RangedChain();
    const cache = new OwnedLogCache();
    chain.add("alice", ACCOUNT, chain.head - 5n);
    expect(await names(chain, cache)).toHaveLength(1);
    // The block holding the claim is reorganised away and the name goes to someone else.
    chain.logs = [];
    chain.stamped.clear();
    chain.head += 1n;
    chain.add("alice", `Q${"b".repeat(128)}`, chain.head - 1n);
    chain.owners.set(registrationName("alice").node, `Q${"b".repeat(128)}`);
    expect(await names(chain, cache)).toEqual(await names(chain));
    expect(await names(chain, cache)).toHaveLength(0);
  });

  it("keeps the fixed tail when the node has no finalized block", async () => {
    const chain = new RangedChain();
    chain.finalizedLag = null;
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    chain.getLogsCalls = [];
    chain.head += 3n;
    await list(chain, cache);
    expect(chain.getLogsCalls[0]?.from).toBe(chain.head - 3n - LOG_TAIL_BLOCKS + 1n);
  });

  it("leaves the cache as it was when a scan fails or is aborted", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const before = cache.state;
    chain.head += 500n;
    chain.failLogsAfter = chain.getLogsCalls.length + 1;
    await expect(list(chain, cache)).rejects.toThrow("node down");
    expect(cache.state).toBe(before);
    chain.failLogsAfter = Infinity;
    const abort = new AbortController();
    abort.abort();
    await expect(list(chain, cache, abort.signal)).rejects.toThrow();
    expect(cache.state).toBe(before);
  });

  it("keeps a malformed answer out of the cache so the next call recovers", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const before = cache.state;
    chain.head += 5n;
    const good = chain.logs;
    const bad = {
      address: config.contracts.QNSRegistry,
      topics: ["0x01"],
      data: "0x",
      blockNumber: "0x10",
      logIndex: "0xffff",
    };
    chain.stamped.set(bad, chain.head - 1n);
    chain.logs = [...good, bad];
    await expect(list(chain, cache)).rejects.toThrow("Invalid");
    expect(cache.state).toBe(before);
    chain.logs = good;
    expect(await list(chain, cache)).toEqual(await list(chain));
  });

  it("does not use a cache from another network, contract set or deployment block", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    for (const other of [
      parseNetworkConfig({ ...config, network: "other-net" }),
      parseNetworkConfig({ ...config, deploymentBlock: 11 }),
      parseNetworkConfig({
        ...config,
        contracts: { ...config.contracts, QRLPublicResolver: `Q${"7".repeat(128)}` },
      }),
    ]) {
      chain.getLogsCalls = [];
      await listOwnedNames(ACCOUNT, { config: other, provider: chain }, [], undefined, { cache });
      expect(chain.getLogsCalls[0]?.from).toBe(BigInt(other.deploymentBlock ?? 1));
      expect(chain.getLogsCalls.length).toBeGreaterThan(100);
      // Restore the original setup's cache for the next case.
      await list(chain, cache);
    }
  });

  it("still shrinks pages on a range refusal with a cache", async () => {
    const chain = new RangedChain();
    chain.rangeLimit = 500n;
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    expect(await names(chain, cache)).toHaveLength(1);
    chain.head += 1n;
    expect(await names(chain, cache)).toHaveLength(1);
  });

  it("keeps the cache when the closing chain check fails", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const before = cache.state;
    chain.head += 5n;
    chain.chainIdBudget = 1;
    await expect(list(chain, cache)).rejects.toThrow("Select chain");
    expect(cache.state).toBe(before);
  });

  it("keeps the cache when an abort arrives during the finalized block read", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const before = cache.state;
    chain.head += 5n;
    const abort = new AbortController();
    chain.onFinalized = () => {
      abort.abort();
    };
    await expect(list(chain, cache, abort.signal)).rejects.toThrow();
    expect(cache.state).toBe(before);
  });

  it("reads the finalized block before the scan", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    await list(chain, new OwnedLogCache());
    expect(chain.sequence[0]).toBe("finalized");
  });

  it("clear() makes the next call read every block", async () => {
    const chain = new RangedChain();
    const cache = new OwnedLogCache();
    await list(chain, cache);
    cache.clear();
    chain.getLogsCalls = [];
    await list(chain, cache);
    expect(chain.getLogsCalls[0]?.from).toBe(BigInt(config.deploymentBlock ?? 1));
  });

  it("reads everything again once the last full scan is older than the age limit", async () => {
    vi.useFakeTimers();
    try {
      const chain = new RangedChain();
      const cache = new OwnedLogCache();
      await list(chain, cache);
      chain.getLogsCalls = [];
      vi.advanceTimersByTime(LOG_CACHE_MAX_AGE_MS - 1);
      await list(chain, cache);
      expect(chain.getLogsCalls[0]?.from).toBeGreaterThan(99_000n);
      chain.getLogsCalls = [];
      vi.advanceTimersByTime(2);
      await list(chain, cache);
      expect(chain.getLogsCalls[0]?.from).toBe(BigInt(config.deploymentBlock ?? 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the cache and scans nothing when the node head is below the boundary", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    const before = cache.state;
    chain.head -= 1000n;
    chain.getLogsCalls = [];
    expect(await list(chain, cache)).toHaveLength(1);
    expect(chain.getLogsCalls).toHaveLength(0);
    expect(cache.state?.scanned).toBe(before?.scanned);
  });

  it("never replaces a higher boundary with a lower one when calls finish out of order", async () => {
    const chain = new RangedChain();
    const cache = new OwnedLogCache();
    await list(chain, cache);
    let release: () => void = () => undefined;
    chain.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chain.head += 10n;
    const slow = list(chain, cache);
    await vi.waitFor(() => {
      expect(chain.sequence.filter((step) => step === "logs").length).toBeGreaterThan(0);
    });
    chain.head += 500n;
    await list(chain, cache);
    const higher = cache.state?.scanned ?? 0n;
    release();
    await slow;
    expect(cache.state?.scanned).toBe(higher);
  });

  it("counts every request for a first scan and 20 refreshes", async () => {
    const run = async (cache?: OwnedLogCache) => {
      const chain = new RangedChain();
      chain.add("alice", ACCOUNT, 500n);
      await list(chain, cache);
      for (let i = 0; i < 20; i++) {
        chain.head += 1n;
        await list(chain, cache);
      }
      return chain.calls.length;
    };
    const before = await run();
    const after = await run(new OwnedLogCache());
    // Every method, head 100,000, 2,000-block pages: 150 getLogs requests per full scan (3183 before and 210 after for getLogs alone).
    expect([before, after]).toEqual([3309, 357]);
  });

  it("resets the cache when genesisHash changes", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const cache = new OwnedLogCache();
    await list(chain, cache);
    chain.getLogsCalls = [];
    const nextGenesis = `0x${"f".repeat(128)}`;
    const nextConfig = { ...config, genesisHash: nextGenesis };
    const origRequest = chain.request.bind(chain);
    chain.request = (args) =>
      args.method === "qrl_getBlockByNumber" && args.params?.[0] === "0x0"
        ? Promise.resolve({ hash: nextGenesis })
        : origRequest(args);
    await listOwnedNames(ACCOUNT, { config: nextConfig, provider: chain }, [], undefined, {
      cache,
    });
    expect(chain.getLogsCalls[0]?.from).toBe(BigInt(config.deploymentBlock ?? 1));
  });

  it("excludes cached logs after head when a lagging node answers below the boundary", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    // Transfer alice away at block 99_500n (inside the finalized cached range).
    const { node } = registrationName("alice");
    chain.registryLog(
      "Transfer(bytes32,address)",
      [`0x${bytes32Word(node)}`],
      `0x${OTHER.slice(1)}`,
    );
    const transferLog = chain.logs[chain.logs.length - 1];
    chain.stamped.set(transferLog, 99_500n);
    chain.owners.set(node, OTHER);
    const cache = new OwnedLogCache();
    expect(await list(chain, cache)).toEqual([]);
    const beforeBoundary = cache.state?.scanned;
    // A lagging node at block 99_000n still sees ACCOUNT as owner at that snapshot.
    chain.head = 99_000n;
    chain.owners.set(node, ACCOUNT);
    chain.getLogsCalls = [];
    const lagging = await list(chain, cache);
    expect(lagging.map((item) => item.node)).toEqual([node]);
    expect(chain.getLogsCalls).toHaveLength(0);
    expect(cache.state?.scanned).toBe(beforeBoundary);
  });

  it("accepts uppercase hexadecimal topics in ownership and transfer logs", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const { node } = registrationName("alice");
    const origRequest = chain.request.bind(chain);
    chain.request = (args) =>
      args.method === "qrl_getLogs"
        ? origRequest(args).then((logs) =>
            Array.isArray(logs)
              ? logs.map((entry: unknown) =>
                  isRecord(entry) && Array.isArray(entry.topics)
                    ? {
                        ...entry,
                        topics: entry.topics.map((topic: unknown) =>
                          typeof topic === "string" ? `0x${topic.slice(2).toUpperCase()}` : topic,
                        ),
                      }
                    : entry,
                )
              : logs,
          )
        : origRequest(args);
    const found = await list(chain, new OwnedLogCache());
    expect(found.map((item) => item.node)).toEqual([node]);
  });
});

describe("a scan kept across a reload", () => {
  it("reads only the tail after the scan is restored from its saved text", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const saved: (string | null)[] = [];
    const first = new OwnedLogCache();
    first.onChange = (text) => saved.push(text);
    const before = await list(chain, first);
    expect(chain.getLogsCalls.length).toBeGreaterThan(100);
    const text = saved.at(-1);
    expect(typeof text).toBe("string");
    // A new page load with the same saved text.
    const reloaded = new OwnedLogCache();
    expect(reloaded.restore(text ?? null)).toBe(true);
    chain.getLogsCalls = [];
    chain.head += 2n;
    const after = await list(chain, reloaded);
    expect(chain.getLogsCalls.length).toBe(3);
    expect(after).toEqual(before);
  });

  it("drops a saved scan that is damaged or for another setup", async () => {
    const chain = new RangedChain();
    chain.add("alice", ACCOUNT, 500n);
    const first = new OwnedLogCache();
    await list(chain, first);
    const text = first.serialize();
    for (const damaged of [
      null,
      "{",
      "[]",
      JSON.stringify({ key: 1 }),
      text?.replace('"scanned":"', '"scanned":"x') ?? "",
      JSON.stringify({ ...JSON.parse(text ?? "{}"), logs: [[{ blockNumber: "bad" }], [], []] }),
    ]) {
      expect(new OwnedLogCache().restore(damaged)).toBe(false);
    }
    // A scan of another network is taken but never used: the key decides.
    const other = new OwnedLogCache();
    other.restore(JSON.stringify({ ...JSON.parse(text ?? "{}"), key: "other" }));
    chain.getLogsCalls = [];
    await list(chain, other);
    expect(chain.getLogsCalls.length).toBeGreaterThan(100);
  });

  it("tells its owner when the scan changes and when it is cleared", async () => {
    const chain = new RangedChain();
    const cache = new OwnedLogCache();
    const seen: (string | null)[] = [];
    cache.onChange = (text) => seen.push(text);
    await list(chain, cache);
    cache.clear();
    expect(seen.at(-1)).toBeNull();
    expect(seen.length).toBeGreaterThan(1);
  });
});

describe("a saved scan dated in the future", () => {
  it("is refused, so a clock set back cannot keep it fresh", async () => {
    const chain = new RangedChain();
    const first = new OwnedLogCache();
    await list(chain, first);
    const text = first.serialize();
    const future = JSON.stringify({ ...JSON.parse(text ?? "{}"), fullAt: Date.now() + 60_000 });
    expect(new OwnedLogCache().restore(future)).toBe(false);
    expect(new OwnedLogCache().restore(text)).toBe(true);
  });
});
