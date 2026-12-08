import { describe, expect, it } from "vitest";
import { GenesisMismatchError } from "./config.js";
import { registerName, type RegistrationOptions } from "./registration.js";
import { ACCOUNT, config as localConfig, MockChain, OTHER } from "./__tests__/mockProvider.js";

const GENESIS = `0x${"a".repeat(128)}`;
const config = { ...localConfig, genesisHash: GENESIS };

class Chain extends MockChain {
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_getBlockByNumber") return Promise.resolve({ hash: GENESIS });
    return super.request(args);
  }
}

function setup(hook?: RegistrationOptions["checkWalletGenesis"]) {
  const chain = new Chain();
  const walletCalls: string[] = [];
  const pageCalls: string[] = [];
  const options: RegistrationOptions = {
    config,
    provider: {
      request: (args) => {
        pageCalls.push(args.method);
        return chain.request(args);
      },
    },
    wallet: {
      request: (args) => {
        walletCalls.push(args.method);
        return chain.request(args);
      },
    },
    account: ACCOUNT,
    transport: "relay",
    primary: false,
    receiptTimeoutMs: 0,
    onUpdate: () => undefined,
    ...(hook ? { checkWalletGenesis: hook } : {}),
  };
  return { chain, options, walletCalls, pageCalls };
}

describe("wallet messages while a name is claimed", () => {
  it("reads block 0 through the wallet on every check when no hook is given", async () => {
    const { options, walletCalls } = setup();
    await registerName("alice", options);
    expect(
      walletCalls.filter((method) => method === "qrl_getBlockByNumber").length,
    ).toBeGreaterThan(4);
  });

  it("sends nothing but the transaction to the wallet once the pairing check is remembered", async () => {
    let checks = 0;
    const { chain, options, walletCalls } = setup(() => {
      checks++;
      return Promise.resolve();
    });
    await registerName("alice", options);
    expect(chain.sent).toHaveLength(4);
    // The library answers qrl_chainId and qrl_accounts from its own state, so only these
    // two reads remain next to the transactions.
    expect(new Set(walletCalls)).toEqual(
      new Set(["qrl_chainId", "qrl_accounts", "qrl_sendTransaction"]),
    );
    expect(walletCalls.filter((method) => method === "qrl_sendTransaction")).toHaveLength(4);
    expect(checks).toBeGreaterThan(0);
  });

  it("P1: requests no transaction when the wallet's account is another one", async () => {
    const { chain, options, walletCalls } = setup(() => Promise.resolve());
    chain.accounts = [OTHER];
    await expect(registerName("alice", options)).rejects.toThrow("Wallet account changed");
    expect(walletCalls).not.toContain("qrl_sendTransaction");
    expect(chain.sent).toHaveLength(0);
  });

  it("P1: sends `from` in the wallet's own letter case", async () => {
    const { chain, options } = setup(() => Promise.resolve());
    const mixed = `Q${"aA".repeat(64)}`;
    chain.accounts = [mixed];
    await registerName("alice", options);
    expect(chain.sent.map((tx) => tx.from)).toEqual([mixed, mixed, mixed, mixed]);
  });

  it("P2: compares the wallet's chain id on every call, with or without the hook", async () => {
    const { chain, options, walletCalls } = setup(() => Promise.resolve());
    chain.chainId = "0x1";
    await expect(registerName("alice", options)).rejects.toThrow("Select chain");
    expect(walletCalls).not.toContain("qrl_sendTransaction");
  });

  it("P2: every transaction names the configured chain", async () => {
    const { chain, options } = setup(() => Promise.resolve());
    await registerName("alice", { ...options, primary: true });
    expect(chain.sent).toHaveLength(5);
    expect(chain.sent.every((tx) => tx.chainId === "0x301824")).toBe(true);
  });

  it("P3: a failing pairing check stops the claim before any request", async () => {
    const { chain, options, walletCalls } = setup(() => Promise.reject(new GenesisMismatchError()));
    await expect(registerName("alice", options)).rejects.toThrow(GenesisMismatchError);
    expect(walletCalls).not.toContain("qrl_sendTransaction");
    expect(chain.sent).toHaveLength(0);
  });

  it("P3: gives the hook the abort signal of the claim", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const abort = new AbortController();
    const { options } = setup((_wallet, _config, signal) => {
      signals.push(signal);
      return Promise.resolve();
    });
    await registerName("alice", { ...options, signal: abort.signal });
    expect(signals.every((signal) => signal === abort.signal)).toBe(true);
  });

  it("P4: everything the page decides on is read from its own node", async () => {
    const { options, walletCalls, pageCalls } = setup(() => Promise.resolve());
    await registerName("alice", options);
    for (const method of [
      "qrl_call",
      "qrl_estimateGas",
      "qrl_getTransactionReceipt",
      "qrl_getTransactionByHash",
      "qrl_blockNumber",
      "qrl_getCode",
    ]) {
      expect(walletCalls).not.toContain(method);
      expect(pageCalls).toContain(method);
    }
  });
});

describe("the claim path's check of the page's node", () => {
  it("asks for a fresh chain id and block 0 before every request", async () => {
    const { chain, options } = setup(() => Promise.resolve());
    const seen: { method: string; fresh?: boolean }[] = [];
    const page = options.provider;
    options.provider = {
      request: (args) => {
        seen.push({ method: args.method, ...(args.fresh ? { fresh: true } : {}) });
        return page.request(args);
      },
    };
    await registerName("alice", options);
    expect(chain.sent).toHaveLength(4);
    const fresh = seen.filter((request) => request.fresh);
    expect(
      fresh.filter((request) => request.method === "qrl_chainId").length,
    ).toBeGreaterThanOrEqual(4);
    expect(
      fresh.filter((request) => request.method === "qrl_getBlockByNumber").length,
    ).toBeGreaterThanOrEqual(4);
  });
});
