import { describe, expect, it } from "vitest";
import {
  isRecord,
  quantity,
  selector,
  stringArgument,
  bytes32Word,
  hashText,
  ZERO_ADDRESS,
} from "./abi.js";
import { parseNetworkConfig } from "./config.js";
import { listOwnedNames } from "./owned.js";
import { registrationName } from "./registration.js";
import { reverseNodeFor } from "./resolver.js";
import { ACCOUNT, config, MockChain } from "./__tests__/mockProvider.js";

const legacy = parseNetworkConfig({ ...config, deploymentBlock: undefined });

const word = (value: number) => value.toString(16).padStart(128, "0");
const padded = (hex: string) => hex.padEnd(Math.ceil(hex.length / 128) * 128, "0");

/** A chain whose reverse name answer is replaced by raw return data or a transport error. */
class RawReverseChain extends MockChain {
  reverse: string | Error | null = null;
  override request(args: Parameters<MockChain["request"]>[0]): Promise<unknown> {
    const call = args.method === "qrl_call" ? args.params?.[0] : undefined;
    if (
      this.reverse !== null &&
      isRecord(call) &&
      typeof call.data === "string" &&
      call.data.startsWith(selector("name(bytes32)")) &&
      call.data.includes(reverseNodeFor(ACCOUNT).slice(2))
    ) {
      return this.reverse instanceof Error
        ? Promise.reject(this.reverse)
        : Promise.resolve(this.reverse);
    }
    return super.request(args);
  }
}

describe("owned name records with a malformed reverse record", () => {
  const body = Buffer.from("first.qrl", "utf8").toString("hex");
  const cases: [string, string][] = [
    ["invalid UTF-8", `0x${word(64)}${word(2)}${padded("fffe")}`],
    ["one-word answer", `0x${word(64)}`],
    ["wrong offset", `0x${word(128)}${word(9)}${padded(body)}`],
    ["extra trailing word", `0x${word(64)}${word(9)}${padded(body)}${word(0)}`],
    ["non-zero padding", `0x${word(64)}${word(9)}${body}${"00".repeat(54)}ff`],
  ];
  const setup = () => {
    const chain = new RawReverseChain();
    const entries = [registrationName("first"), registrationName("second")];
    for (const entry of entries) {
      chain.seed(entry.name, ACCOUNT);
      chain.resolvers.set(entry.node, config.contracts.QRLPublicResolver ?? "");
      chain.addresses.set(entry.node, ACCOUNT);
      chain.spellings.set(entry.node, entry.name);
    }
    chain.resolvers.set(reverseNodeFor(ACCOUNT), config.contracts.QRLPublicResolver ?? "");
    return { chain, entries };
  };

  it.each(cases)("lists every name with no primary for %s", async (_label, response) => {
    const { chain, entries } = setup();
    chain.reverse = response;
    const names = await listOwnedNames(ACCOUNT, { config, provider: chain });
    expect(names.map((item) => item.name).sort()).toEqual(entries.map((e) => e.name).sort());
    expect(names.every((item) => item.primary === false)).toBe(true);
  });

  it("still rejects when the reverse read fails in transport", async () => {
    const { chain } = setup();
    chain.reverse = new Error("node unreachable");
    await expect(listOwnedNames(ACCOUNT, { config, provider: chain })).rejects.toThrow(
      "node unreachable",
    );
  });
});

describe("owned name records", () => {
  it("reads external names and verified primary status at the ownership snapshot", async () => {
    const chain = new MockChain();
    const primary = registrationName("first");
    const secondary = registrationName("second");
    for (const entry of [primary, secondary]) {
      chain.seed(entry.name, ACCOUNT);
      chain.resolvers.set(entry.node, config.contracts.QRLPublicResolver ?? "");
      chain.addresses.set(entry.node, ACCOUNT);
      chain.spellings.set(entry.node, entry.name);
    }
    chain.primary = primary.name;
    chain.resolvers.set(reverseNodeFor(ACCOUNT), config.contracts.QRLPublicResolver ?? "");
    const names = await listOwnedNames(ACCOUNT, { config, provider: chain });
    expect(names).toEqual(
      [primary, secondary].map(({ name, node, labelHash }) => ({
        name,
        node,
        labelHash,
        primary: name === primary.name,
        records: {
          resolver: config.contracts.QRLPublicResolver,
          resolverStatus: "usable",
          address: ACCOUNT,
          spelling: name,
        },
      })),
    );
    for (const request of chain.calls.filter((request) => request.method === "qrl_call")) {
      expect(request.params?.[1]).toBe("0x20");
    }
    expect(chain.sent).toHaveLength(0);
  });

  it("keeps missing records explicit and accepts only hash-matching stored spellings", async () => {
    const chain = new MockChain();
    chain.seed("alice", ACCOUNT);
    const parsed = registrationName("alice");
    expect((await listOwnedNames(ACCOUNT, { config, provider: chain }))[0]).toMatchObject({
      name: null,
      primary: false,
      records: { resolver: ZERO_ADDRESS, address: null, spelling: null },
    });
    chain.resolvers.set(parsed.node, config.contracts.QRLPublicResolver ?? "");
    chain.spellings.set(parsed.node, "someone-else.qrl");
    expect((await listOwnedNames(ACCOUNT, { config, provider: chain }))[0]).toMatchObject({
      name: null,
      primary: false,
      records: { address: null, spelling: "someone-else.qrl" },
    });
    chain.spellings.set(parsed.node, parsed.name);
    expect((await listOwnedNames(ACCOUNT, { config, provider: chain }))[0]?.name).toBe(parsed.name);
  });
});

describe("deployment block validation", () => {
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, null, "4", true])(
    "rejects an invalid supplied deployment block: %s",
    (deploymentBlock) => {
      expect(() => parseNetworkConfig({ ...config, deploymentBlock })).toThrow("positive integer");
    },
  );
  it.each([1, 4, Number.MAX_SAFE_INTEGER])("accepts block %s", (deploymentBlock) => {
    expect(parseNetworkConfig({ ...config, deploymentBlock }).deploymentBlock).toBe(
      deploymentBlock,
    );
  });
  it("preserves a missing deployment block so callers can disclose incomplete history", () => {
    expect(legacy.deploymentBlock).toBeUndefined();
    expect(parseNetworkConfig(JSON.parse(JSON.stringify(legacy))).deploymentBlock).toBeUndefined();
  });
});

class PagedChain extends MockChain {
  pages: { address: unknown; topic: unknown; from: bigint; to: bigint }[] = [];
  attempts = 0;
  head = 4103n;
  limit = 2000n;
  refuseResolverOnly = false;
  message = "qrl_getLogs block range exceeds maximum 127 blocks";
  onRefusal: (() => void) | undefined;
  override request(args: Parameters<MockChain["request"]>[0]): Promise<unknown> {
    if (args.method === "qrl_blockNumber") return Promise.resolve(`0x${this.head.toString(16)}`);
    if (args.method === "qrl_getLogs") {
      this.attempts++;
      const filter = args.params?.[0];
      if (!isRecord(filter)) throw new Error("Missing log filter");
      const from = quantity(filter.fromBlock);
      const to = quantity(filter.toBlock);
      if (from === 0n) throw new Error("from genesis is not allowed; supply a recent fromBlock");
      if (
        to - from + 1n > this.limit &&
        (!this.refuseResolverOnly || filter.address === config.contracts.QRLPublicResolver)
      ) {
        this.onRefusal?.();
        return Promise.reject(Object.assign(new Error(this.message), { code: -32602 }));
      }
      const topics: unknown = filter.topics;
      this.pages.push({
        address: filter.address,
        topic: Array.isArray(topics) ? topics[0] : undefined,
        from,
        to,
      });
      // Only the final page has a registration and published spelling.
      if (to !== this.head) return Promise.resolve([]);
    }
    return super.request(args);
  }
}

describe("owned-name log ranges", () => {
  it.each([
    {
      label: "configured deployment",
      network: config,
      limit: 2000n,
      resolverOnly: false,
      message: "unused",
    },
    {
      label: "legacy fallback",
      network: legacy,
      limit: 2000n,
      resolverOnly: false,
      message: "unused",
    },
    {
      label: "explicit block limit",
      network: config,
      limit: 127n,
      resolverOnly: false,
      message: "qrl_getLogs block range exceeds maximum 127 blocks",
    },
    {
      label: "resolver block limit",
      network: config,
      limit: 127n,
      resolverOnly: true,
      message: "qrl_getLogs block range limit is 127",
    },
    {
      label: "unnamed block limit",
      network: config,
      limit: 127n,
      resolverOnly: false,
      message: "requested block range is too large",
    },
    {
      label: "comma separated limit",
      network: config,
      limit: 1000n,
      resolverOnly: false,
      message: "limited to 1,000 blocks",
    },
  ])(
    "pages $label without gaps and verifies owners at one head",
    async ({ network, limit, resolverOnly, message }) => {
      const chain = new PagedChain();
      chain.limit = limit;
      chain.refuseResolverOnly = resolverOnly;
      chain.message = message;
      chain.seed("alice", ACCOUNT);
      const parsed = registrationName("alice");
      chain.nameLogs = [
        {
          address: config.contracts.QRLPublicResolver,
          topics: [
            `0x${bytes32Word(hashText("NameChanged(bytes32,string)"))}`,
            `0x${bytes32Word(parsed.node)}`,
          ],
          data: `0x${stringArgument(parsed.name)}`,
        },
      ];
      expect(await listOwnedNames(ACCOUNT, { config: network, provider: chain })).toMatchObject([
        { name: parsed.name, node: parsed.node, labelHash: parsed.labelHash },
      ]);
      const topic = (signature: string) => `0x${bytes32Word(hashText(signature))}`;
      for (const [address, signature] of [
        [config.contracts.QNSRegistry, "NewOwner(bytes32,bytes32,address)"],
        [config.contracts.QRLPublicResolver, "NameChanged(bytes32,string)"],
        [config.contracts.QNSRegistry, "Transfer(bytes32,address)"],
      ] as const) {
        let next = BigInt(network.deploymentBlock ?? 1);
        for (const page of chain.pages.filter(
          (item) => item.address === address && item.topic === topic(signature),
        )) {
          // A resolver refusal retries the registry page with the smaller range.
          if (
            resolverOnly &&
            address === config.contracts.QNSRegistry &&
            page.to - page.from + 1n > limit
          )
            continue;
          expect(page.from).toBe(next);
          expect(page.to - page.from + 1n).toBeLessThanOrEqual(limit);
          next = page.to + 1n;
        }
        expect(next).toBe(chain.head + 1n);
      }
      expect(
        chain.calls.some(
          (call) =>
            call.method === "qrl_call" && call.params?.[1] === `0x${chain.head.toString(16)}`,
        ),
      ).toBe(true);
      expect(chain.sent).toHaveLength(0);
    },
  );

  it("does not request logs when the head predates deployment", async () => {
    const chain = new PagedChain();
    chain.head = 3n;
    expect(await listOwnedNames(ACCOUNT, { config, provider: chain })).toEqual([]);
    expect(chain.attempts).toBe(0);
  });
  it("stops at a refused single block", async () => {
    const chain = new PagedChain();
    chain.limit = 0n;
    chain.head = 10n;
    await expect(listOwnedNames(ACCOUNT, { config, provider: chain })).rejects.toThrow("maximum");
    expect(chain.attempts).toBe(1);
  });
  it("propagates unrelated errors without retries", async () => {
    const chain = new PagedChain();
    chain.limit = 0n;
    chain.message = "RPC authentication failed";
    await expect(listOwnedNames(ACCOUNT, { config, provider: chain })).rejects.toThrow(
      chain.message,
    );
    expect(chain.attempts).toBe(1);
  });
  it("stops an aborted range retry", async () => {
    const chain = new PagedChain();
    const abort = new AbortController();
    chain.limit = 1n;
    chain.onRefusal = () => {
      abort.abort();
    };
    await expect(
      listOwnedNames(ACCOUNT, { config, provider: chain }, [], abort.signal),
    ).rejects.toThrow("aborted");
    expect(chain.attempts).toBe(1);
  });
  it("rejects block zero even if a caller bypasses configuration parsing", async () => {
    const chain = new PagedChain();
    await expect(
      listOwnedNames(ACCOUNT, { config: { ...config, deploymentBlock: 0 }, provider: chain }),
    ).rejects.toThrow("positive integer");
    expect(chain.attempts).toBe(0);
  });
});
