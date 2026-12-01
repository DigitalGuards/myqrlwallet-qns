import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registrationTransaction } from "@qns/sdk";
import { ACCOUNT, config, MockChain } from "../../sdk/src/__tests__/mockProvider";
import { deferred } from "./__tests__/mockExtension";
import { App, RECHECK_INTERVAL_MS } from "./App";
import { savePendingClaim } from "./storage";
import { WalletController, type WalletProvider } from "./wallet";

/** A chain whose receipts the test holds back, per transaction hash. */
class Chain extends MockChain {
  pendingHashes = new Set<string>();
  held = new Map<string, ReturnType<typeof deferred<null>>>();
  receiptCalls: string[] = [];
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_getTransactionReceipt") {
      const hash = String(args.params?.[0]);
      this.receiptCalls.push(hash);
      if (this.pendingHashes.has(hash)) return Promise.resolve(null);
      const held = this.held.get(hash);
      if (held) return held.promise.then(() => super.request(args));
    }
    return super.request(args);
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function twoHashes(chain: Chain): Promise<[string, string]> {
  const tx = registrationTransaction("alice", ACCOUNT, "register", config);
  const first = await chain.request({ method: "qrl_sendTransaction", params: [tx] });
  const second = await chain.request({ method: "qrl_sendTransaction", params: [tx] });
  if (typeof first !== "string" || typeof second !== "string") throw new Error("Missing hash");
  return [first, second];
}

async function mount(chain: Chain) {
  const controller = new WalletController(config);
  const provider: WalletProvider = {
    request: (args) => chain.request(args),
    listen: () => () => undefined,
  };
  render(<App config={config} provider={chain} controller={controller} />);
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider,
    }),
  );
  await screen.findByText("Ready");
}

const tick = async () => {
  await act(async () => {
    vi.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
    await Promise.resolve();
  });
};

function save(hash: string, trackedHash?: string) {
  savePendingClaim(config, {
    name: "alice.qrl",
    account: ACCOUNT,
    attemptId: "a1",
    update: { step: "register", status: "unconfirmed", hash },
    ...(trackedHash ? { trackedHash } : {}),
  });
}

it("also looks at the tracked hash and goes on when that one leaves pending", async () => {
  const chain = new Chain();
  const [recorded, tracked] = await twoHashes(chain);
  chain.pendingHashes.add(recorded);
  save(recorded, tracked);
  await mount(chain);
  chain.receiptCalls.length = 0;
  await tick();
  await waitFor(() => {
    expect(chain.receiptCalls).toContain(tracked);
  });
  // The tracked transaction is mined: the page reads the name and its records.
  await waitFor(() => {
    expect(chain.calls.some((call) => call.method === "qrl_blockNumber")).toBe(true);
  });
});

it("does not pull the user back to the pending name when a slow look ends", async () => {
  const chain = new Chain();
  const [recorded] = await twoHashes(chain);
  const gate = deferred<null>();
  chain.held.set(recorded, gate);
  save(recorded);
  await mount(chain);
  chain.receiptCalls.length = 0;
  await tick();
  await waitFor(() => {
    expect(chain.receiptCalls).toContain(recorded);
  });
  // While the look waits, the user searches another name.
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "bob" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("bob.qrl", { selector: "dd" });
  await act(async () => {
    gate.resolve(null);
    await Promise.resolve();
    await Promise.resolve();
  });
  const input = screen.getByLabelText("Name");
  expect(input instanceof HTMLInputElement && input.value).toBe("bob");
});

it("starts its first look at once when the watched hashes change while an old look is open", async () => {
  const chain = new Chain();
  const [recorded, tracked] = await twoHashes(chain);
  chain.pendingHashes.add(recorded);
  chain.pendingHashes.add(tracked);
  // The first look never ends.
  chain.held.set(recorded, deferred<null>());
  chain.pendingHashes.delete(recorded);
  save(recorded);
  await mount(chain);
  chain.receiptCalls.length = 0;
  await tick();
  await waitFor(() => {
    expect(chain.receiptCalls).toContain(recorded);
  });
  // The user tracks another hash: the watching starts again with its own flags.
  chain.receiptCalls.length = 0;
  save(recorded, tracked);
  fireEvent.change(await screen.findByLabelText("Transaction hash"), {
    target: { value: tracked },
  });
  fireEvent.click(screen.getByRole("button", { name: "Track transaction" }));
  await tick();
  await waitFor(() => {
    expect(chain.receiptCalls).toContain(tracked);
  });
});
