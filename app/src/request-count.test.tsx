import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registrationName, registrationTransaction, type RpcProvider } from "@qns/sdk";
import {
  ACCOUNT,
  config as baseConfig,
  CONTROLLER,
  MockChain,
} from "../../sdk/src/__tests__/mockProvider";

const config = { ...baseConfig, genesisHash: `0x${"a".repeat(64)}` };
const controllerRecord = {
  ...config,
  contracts: { ...config.contracts, QRLRegistrarController: CONTROLLER },
};
import { App } from "./App";
import { httpProvider, isRecord } from "./rpc";
import { rememberName, savePendingClaim } from "./storage";
import { WalletController, type WalletProvider } from "./wallet";

const HEAD = 92_010n;
class Big extends MockChain {
  private readonly base = Date.now();
  /** One block a minute, as on the test network. */
  head(): bigint {
    return HEAD + BigInt(Math.floor((Date.now() - this.base) / 60_000));
  }
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_blockNumber") return Promise.resolve(`0x${this.head().toString(16)}`);
    if (args.method === "qrl_getBlockByNumber") {
      const tag = args.params?.[0];
      if (tag === "finalized")
        return Promise.resolve({ number: `0x${(this.head() - 22n).toString(16)}` });
      return Promise.resolve({ hash: `0x${"a".repeat(64)}`, number: "0x0" });
    }
    if (args.method === "qrl_getLogs") {
      return super.request(args).then((logs) => {
        const filter = args.params?.[0];
        if (!isRecord(filter)) throw new Error("filter");
        const from = BigInt(String(filter.fromBlock));
        const to = BigInt(String(filter.toBlock));
        return Array.isArray(logs) ? (from <= 20n && 20n <= to ? logs : []) : logs;
      });
    }
    return super.request(args);
  }
}

/** Page requests by phase, counted at the transport, through the real httpProvider. */
function bodyOf(init: unknown): { id: number; method: string } {
  const body = rawBody(init);
  if (typeof body.id !== "number" || typeof body.method !== "string") throw new Error("body");
  return { id: body.id, method: body.method };
}
function rawBody(init: unknown): Record<string, unknown> {
  const body: unknown =
    isRecord(init) && typeof init.body === "string" ? JSON.parse(init.body) : null;
  if (!isRecord(body)) throw new Error("body");
  return body;
}
function rawParams(init: unknown): unknown[] {
  const { params } = rawBody(init);
  return Array.isArray(params) ? params : [];
}

let counts: Record<string, Record<string, number>> = {};
let phase = "";
let inflight = 0;
let maxInflight = 0;
function counting(chain: MockChain): RpcProvider {
  vi.stubGlobal("fetch", async (_url: string, init: unknown) => {
    const body = bodyOf(init);
    const bucket = (counts[phase] ??= {});
    bucket[body.method] = (bucket[body.method] ?? 0) + 1;
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      await Promise.resolve();
      await Promise.resolve();
      const result = await chain.request({ method: body.method, params: rawParams(init) });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    } finally {
      inflight--;
    }
  });
  return httpProvider("https://rpc.test");
}
const flush = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
async function until(test: () => boolean, limitMs: number, step = 500) {
  for (let t = 0; t < limitMs && !test(); t += step) await flush(step);
}
function seedOwned(chain: MockChain, name: string) {
  const parsed = registrationName(name);
  chain.seed(parsed.name, ACCOUNT);
  chain.resolvers.set(parsed.node, config.contracts.QRLPublicResolver ?? "");
  chain.addresses.set(parsed.node, ACCOUNT);
  chain.spellings.set(parsed.node, parsed.name);
  rememberName(config, parsed.name);
}
async function mountApp(chain: MockChain, connect: boolean, record = config) {
  const controller = new WalletController(record);
  const page = counting(chain);
  const provider: WalletProvider = {
    request: (args) => chain.request(args),
    listen: () => () => undefined,
  };
  render(<App config={record} provider={page} controller={controller} />);
  if (connect)
    await act(() =>
      controller.connectExtension({ id: "com.qrlwallet.extension", name: "Ext", provider }),
    );
  return controller;
}
const methodCount = (p: string, method: string) => counts[p]?.[method] ?? 0;
const total = (p: string) => Object.values(counts[p] ?? {}).reduce((a, b) => a + b, 0);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  inflight = 0;
  maxInflight = 0;
  counts = {};
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("A load and idle 60 s", async () => {
  phase = "A-load-idle-60s";
  await mountApp(new Big(), false);
  await flush(60_000);
  expect(total(phase)).toBeLessThanOrEqual(20);
  expect(maxInflight).toBeLessThanOrEqual(2);
});

it("B connect and My names (full scan, 3 names)", async () => {
  phase = "B-connect-my-names";
  const chain = new Big();
  ["alice", "bob", "carol"].forEach((n) => {
    seedOwned(chain, n);
  });
  await mountApp(chain, true);
  await until(() => screen.queryAllByText("alice.qrl").length > 0, 60_000);
  await flush(5_000);
  expect(total("B-connect-my-names")).toBeLessThanOrEqual(200);
  // The one full scan: 46 pages of three filters.
  expect(methodCount("B-connect-my-names", "qrl_getLogs")).toBeLessThanOrEqual(150);
  phase = "B2-idle-60s-after";
  await flush(60_000);
  expect(total(phase)).toBe(0);
});

it("C search a name", async () => {
  phase = "C0";
  const chain = new Big();
  ["alice"].forEach((n) => {
    seedOwned(chain, n);
  });
  await mountApp(chain, true);
  await flush(10_000);
  phase = "C-search";
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "dave" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await flush(10_000);
  expect(total("C-search")).toBeLessThanOrEqual(25);
  // No second scan for a search: only the short tail is read.
  expect(methodCount("C-search", "qrl_getLogs")).toBeLessThanOrEqual(3);
});

it("D claim with 60 s blocks", async () => {
  phase = "D0";
  const chain = new Big();
  const send = chain.request.bind(chain);
  chain.request = (args) => {
    if (args.method === "qrl_sendTransaction") {
      chain.receiptPending = true;
      setTimeout(() => {
        chain.receiptPending = false;
      }, 60_000);
    }
    return send(args);
  };
  await mountApp(chain, true);
  await flush(5_000);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await flush(5_000);
  phase = "D-claim";
  fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
  await until(() => /alice.qrl is ready/.test(document.body.textContent ?? ""), 900_000, 1_000);

  expect(/alice.qrl is ready/.test(document.body.textContent ?? "")).toBe(true);
  // Four steps here (no primary name); a fifth costs about a quarter more of the claim phase.
  const claim = total("D-claim");
  expect(claim).toBeLessThanOrEqual(300);
  expect(total("D0") + Math.ceil((claim * 5) / 4)).toBeLessThanOrEqual(560);
  expect(maxInflight).toBeLessThanOrEqual(2);
});

it("E reload with a claim pending, 68 s", async () => {
  phase = "E0";
  const chain = new Big();
  seedOwned(chain, "alice");
  // The page has been open before: its scan is kept for this tab.
  await mountApp(chain, true);
  await flush(10_000);
  cleanup();
  const hash = await chain.request({
    method: "qrl_sendTransaction",
    params: [registrationTransaction("frank", ACCOUNT, "register", config)],
  });
  if (typeof hash !== "string") throw new Error("hash");
  chain.receiptPending = true;
  savePendingClaim(config, {
    name: "frank.qrl",
    account: ACCOUNT,
    attemptId: "a1",
    update: { step: "register", status: "unconfirmed", hash, nonce: "0x0" },
  });
  phase = "E-reload-pending-68s";
  await mountApp(chain, true);
  await flush(68_000);
  expect(total(phase)).toBeLessThanOrEqual(100);
  // The scan of the first page load is used again; only its tail is read.
  expect(methodCount("E0", "qrl_getLogs")).toBeGreaterThan(100);
  expect(methodCount(phase, "qrl_getLogs")).toBeLessThanOrEqual(6);
  expect(maxInflight).toBeLessThanOrEqual(2);
});

it("F one-step claim with 60 s blocks needs fewer reads than five steps", async () => {
  phase = "F0";
  const chain = new Big();
  const send = chain.request.bind(chain);
  chain.request = (args) => {
    if (args.method === "qrl_sendTransaction") {
      chain.receiptPending = true;
      setTimeout(() => {
        chain.receiptPending = false;
      }, 60_000);
    }
    return send(args);
  };
  await mountApp(chain, true, controllerRecord);
  await flush(5_000);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await flush(5_000);
  phase = "F-claim";
  fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
  await until(() => /alice.qrl is ready/.test(document.body.textContent ?? ""), 300_000, 1_000);
  expect(/alice.qrl is ready/.test(document.body.textContent ?? "")).toBe(true);
  expect(chain.sent).toHaveLength(1);
  // One transaction: a fifth of the approvals, far fewer reads than the 286 of four steps.
  expect(total("F-claim")).toBeLessThanOrEqual(130);
  expect(maxInflight).toBeLessThanOrEqual(2);
});

it("G search without a wallet on a controller network adds one read", async () => {
  phase = "G0";
  const chain = new Big();
  await mountApp(chain, false, controllerRecord);
  await flush(5_000);
  phase = "G-search-1";
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await flush(10_000);
  expect((document.body.textContent ?? "").includes("1 wallet approval")).toBe(true);
  expect(total("G-search-1")).toBeLessThanOrEqual(25);
  phase = "G-search-2";
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "bobby" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await flush(10_000);
  expect((document.body.textContent ?? "").includes("Claim bobby.qrl: 1 wallet approval")).toBe(
    true,
  );
  // The controller setting is kept: the second search reads no more than the first.
  expect(total("G-search-2")).toBeLessThanOrEqual(total("G-search-1"));
  expect(maxInflight).toBeLessThanOrEqual(2);
});
