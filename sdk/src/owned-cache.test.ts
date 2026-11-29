import { describe, expect, it } from "vitest";
import { isRecord, quantity } from "./abi.js";
import { parseNetworkConfig } from "./config.js";
import { listOwnedNames, LOG_TAIL_BLOCKS, OwnedLogCache } from "./owned.js";
import { registrationName } from "./registration.js";
import { ACCOUNT, config, MockChain } from "./__tests__/mockProvider.js";

/** A mock chain whose log queries honour the requested block range and whose head can move. */
class RangedChain extends MockChain {
  head = 100_000n;
  finalizedLag: bigint | null = 22n;
  rangeLimit = 2000n;
  stamped = new Map<unknown, bigint>();
  getLogsCalls: { from: bigint; to: bigint }[] = [];
  failLogsAfter = Infinity;
  add(name: string, owner: string, block: bigint): void {
    this.seed(name, owner);
    const log = this.logs[this.logs.length - 1];
    this.stamped.set(log, block);
  }
  private at(entry: unknown): bigint {
    return this.stamped.get(entry) ?? 20n;
  }
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_blockNumber") {
      this.calls.push(args);
      return Promise.resolve(`0x${this.head.toString(16)}`);
    }
    if (args.method === "qrl_getBlockByNumber") {
      this.calls.push(args);
      if (this.finalizedLag === null) return Promise.reject(new Error("invalid block tag"));
      return Promise.resolve({ number: `0x${(this.head - this.finalizedLag).toString(16)}` });
    }
    if (args.method === "qrl_getLogs") {
      const filter = args.params?.[0];
      if (!isRecord(filter)) throw new Error("Invalid log filter");
      const from = quantity(filter.fromBlock);
      const to = quantity(filter.toBlock);
      this.getLogsCalls.push({ from, to });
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

  it("counts requests for a first scan and 20 refreshes", async () => {
    const run = async (cache?: OwnedLogCache) => {
      const chain = new RangedChain();
      chain.add("alice", ACCOUNT, 500n);
      await list(chain, cache);
      for (let i = 0; i < 20; i++) {
        chain.head += 1n;
        await list(chain, cache);
      }
      return chain.calls.filter((call) => call.method === "qrl_getLogs").length;
    };
    const before = await run();
    const after = await run(new OwnedLogCache());
    // Numbers measured at head 100,000 with a 2,000-block page: 50 pages of 3 filters per scan.
    expect([before, after]).toEqual([3183, 210]);
  });
});
