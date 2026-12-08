import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenesisMismatchError } from "@qns/sdk";
import { ACCOUNT, config as localConfig, OTHER } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { GENESIS_DEADLINE_MS, WalletController, WalletUnansweredError } from "./wallet";

const GENESIS = `0x${"a".repeat(128)}`;
const config = { ...localConfig, genesisHash: GENESIS };
const REMEMBERED = `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry ?? "pending"}`;
const PROOF = `${REMEMBERED}:network`;

/** A relay wallet that counts how often block 0 is read through it. */
class Wallet extends TestWallet {
  genesis = GENESIS;
  mute = false;
  reads = 0;
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_getBlockByNumber") {
      this.reads++;
      return this.mute ? new Promise(() => undefined) : Promise.resolve({ hash: this.genesis });
    }
    return super.request(args);
  }
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const stops: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

/** A restored pairing whose wallet is in the channel. */
async function paired(relay = new Wallet()) {
  relay.stored = true;
  relay.connected = true;
  localStorage.setItem(REMEMBERED, "relay");
  const controller = new WalletController(config, () => relay);
  stops.push(controller.start());
  await settle();
  return { relay, controller };
}

describe("the pairing check", () => {
  it("reads block 0 through the wallet once, right after the account is approved", async () => {
    const { relay, controller } = await paired();
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(relay.reads).toBe(1);
    await controller.verifyWalletGenesis(relay);
    await controller.checkWalletNetwork(relay);
    await controller.verifyWalletGenesis(relay);
    expect(relay.reads).toBe(1);
  });

  it("is remembered with the session, bound to the channel, chain, genesis and account", async () => {
    await paired();
    expect(JSON.parse(localStorage.getItem(PROOF) ?? "null")).toEqual({
      channel: "channel-1",
      chainId: config.chainId,
      genesis: GENESIS,
      account: ACCOUNT,
    });
  });

  it("survives a page reload", async () => {
    await paired();
    const { relay, controller } = await paired(new Wallet());
    await controller.verifyWalletGenesis(relay);
    expect(relay.reads).toBe(0);
  });

  it("does not read while the wallet is away, and a restored session reads when it appears", async () => {
    const away = new Wallet();
    away.present = false;
    const { relay, controller } = await paired(away);
    expect(relay.reads).toBe(0);
    relay.present = true;
    relay.emit("connect");
    await settle();
    expect(relay.reads).toBe(1);
    await controller.verifyWalletGenesis(relay);
    expect(relay.reads).toBe(1);
  });

  it("is void for another channel", async () => {
    await paired();
    const other = new Wallet();
    other.channelId = "channel-2";
    const { controller } = await paired(other);
    expect(other.reads).toBe(1);
    await controller.verifyWalletGenesis(other);
    expect(other.reads).toBe(1);
  });

  it("is dropped on disconnect", async () => {
    const { relay, controller } = await paired();
    await controller.disconnect();
    expect(localStorage.getItem(PROOF)).toBeNull();
    relay.stored = true;
    relay.connected = true;
    localStorage.setItem(REMEMBERED, "relay");
    stops.push(controller.start());
    await settle();
    expect(relay.reads).toBe(2);
  });

  it("is dropped on a new pairing", async () => {
    const { relay, controller } = await paired();
    await controller.pair(true);
    expect(localStorage.getItem(PROOF)).toBeNull();
    relay.accounts = [ACCOUNT];
    relay.emit("connect");
    await settle();
    // The new pairing is read again.
    expect(relay.reads).toBeGreaterThan(1);
  });

  it("is dropped when the account changes", async () => {
    const { relay, controller } = await paired();
    relay.emit("accountsChanged", [OTHER]);
    await settle();
    expect(controller.getSnapshot().account).toBe(OTHER);
    expect(relay.reads).toBe(2);
    expect(JSON.parse(localStorage.getItem(PROOF) ?? "null")).toMatchObject({ account: OTHER });
  });

  it("is dropped when the chain changes", async () => {
    const { relay } = await paired();
    relay.emit("chainChanged", "0x1");
    expect(localStorage.getItem(PROOF)).toBeNull();
    relay.emit("connect");
    await settle();
    expect(relay.reads).toBe(2);
  });

  it("is not remembered when block 0 is another one", async () => {
    const wrong = new Wallet();
    wrong.genesis = `0x${"b".repeat(128)}`;
    const { relay, controller } = await paired(wrong);
    expect(localStorage.getItem(PROOF)).toBeNull();
    await expect(controller.verifyWalletGenesis(relay)).rejects.toThrow(GenesisMismatchError);
    const reported: Error[] = [];
    await controller.checkWalletNetwork(relay, (error) => reported.push(error));
    await settle();
    expect(reported[0]).toBeInstanceOf(GenesisMismatchError);
  });

  it("shares one read between the page's check and a claim", async () => {
    const quiet = new Wallet();
    quiet.present = false;
    const { relay, controller } = await paired(quiet);
    relay.present = true;
    await Promise.all([
      controller.verifyWalletGenesis(relay),
      controller.verifyWalletGenesis(relay),
      controller.checkWalletNetwork(relay),
    ]);
    expect(relay.reads).toBe(1);
  });

  it("gives up on a wallet that does not answer, so a claim never waits for ever", async () => {
    vi.useFakeTimers();
    const sleeping = new Wallet();
    sleeping.mute = true;
    const { relay, controller } = await paired(sleeping);
    const result = controller.verifyWalletGenesis(relay);
    const caught = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(GENESIS_DEADLINE_MS + 1);
    expect(await caught).toBeInstanceOf(WalletUnansweredError);
    // The page's own check settles at once and does not turn an unanswered wallet into an error.
    const reported: Error[] = [];
    await expect(
      controller.checkWalletNetwork(relay, (error) => reported.push(error)),
    ).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(GENESIS_DEADLINE_MS + 1);
    expect(reported).toEqual([]);
  });

  it("lets the user stop waiting for the read", async () => {
    const sleeping = new Wallet();
    sleeping.mute = true;
    const { relay, controller } = await paired(sleeping);
    const abort = new AbortController();
    const result = controller.verifyWalletGenesis(relay, abort.signal);
    const caught = result.catch((error: unknown) => error);
    abort.abort(new Error("stopped"));
    expect(await caught).toEqual(new Error("stopped"));
  });
});

describe("answers that arrive before the claim is restored", () => {
  const HASH = `0x${"c".repeat(128)}`;
  it("holds transaction answers by request id and ignores other methods", async () => {
    const { relay, controller } = await paired();
    relay.emit("late_response", { id: "a-1", method: "qrl_sendTransaction", result: HASH });
    relay.emit("late_response", { id: "a-2", method: "qrl_accounts", result: [ACCOUNT] });
    relay.emit("late_response", { id: "a-3", method: "qrl_sendTransaction", result: HASH });
    controller.expectLateResponse("a-1");
    expect(controller.getSnapshot().lateTransaction).toMatchObject({ id: "a-1", hash: HASH });
  });

  it("settles only on an answer that carries a wallet code", async () => {
    const { relay, controller } = await paired();
    relay.emit("late_response", {
      id: "b-1",
      method: "qrl_sendTransaction",
      error: { code: "response_lost", message: "lost" },
    });
    controller.expectLateResponse("b-1");
    expect(controller.getSnapshot().lateTransaction).toBeNull();
    relay.emit("late_response", {
      id: "b-2",
      method: "qrl_sendTransaction",
      error: { code: -32000, message: "Insufficient funds" },
    });
    controller.expectLateResponse("b-2");
    expect(controller.getSnapshot().lateTransaction).toMatchObject({
      id: "b-2",
      error: "Insufficient funds",
    });
  });
});

describe("waiting for the pairing check", () => {
  it("leaves no listener on the claim's signal and keeps one read in flight", async () => {
    vi.useFakeTimers();
    const sleeping = new Wallet();
    sleeping.mute = true;
    sleeping.present = false;
    const { relay, controller } = await paired(sleeping);
    const abort = new AbortController();
    const add = vi.spyOn(abort.signal, "addEventListener");
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    // Five steps, each asking the check twice, each after the earlier deadline.
    for (let step = 0; step < 5; step++) {
      for (let call = 0; call < 2; call++) {
        const result = controller.verifyWalletGenesis(relay, abort.signal);
        const caught = result.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(GENESIS_DEADLINE_MS + 1);
        expect(await caught).toBeInstanceOf(WalletUnansweredError);
      }
    }
    expect(relay.reads).toBe(1);
    expect(add.mock.calls.length).toBe(remove.mock.calls.length);
    expect(add.mock.calls.length).toBeGreaterThan(0);
  });
});

describe("reads through the wallet at pairing and after a reload", () => {
  /** A wallet whose account answer comes when the test says so. */
  class Undecided extends Wallet {
    shared = false;
    approve: (accounts: string[]) => void = () => undefined;
    override getAccounts(): string[] {
      return this.shared ? this.accounts : [];
    }
    override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
      if (args.method === "qrl_requestAccounts")
        return new Promise((resolve) => {
          this.approve = (accounts) => {
            this.shared = true;
            resolve(accounts);
          };
        });
      return super.request(args);
    }
  }

  it("reads block 0 once for a pairing and not again after a reload", async () => {
    const relay = new Undecided();
    const controller = new WalletController(config, () => relay);
    stops.push(controller.start());
    await controller.pair();
    relay.stored = true;
    relay.connected = true;
    // The wallet is in the channel before any account is approved.
    relay.emit("statusChanged", "connected");
    relay.emit("connect");
    relay.emit("connect");
    await settle();
    expect(relay.reads).toBe(0);
    relay.approve([ACCOUNT]);
    await settle();
    // The library reports the account and the connection again after the approval.
    relay.emit("accountsChanged", [ACCOUNT]);
    relay.emit("connect");
    relay.emit("statusChanged", "connected");
    await settle();
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(relay.reads).toBe(1);
    // A reload: a new page with the same stored pairing.
    const again = new Wallet();
    again.stored = true;
    again.connected = true;
    const reloaded = new WalletController(config, () => again);
    stops.push(reloaded.start());
    await settle();
    again.emit("connect");
    again.emit("statusChanged", "connected");
    await settle();
    expect(reloaded.getSnapshot().account).toBe(ACCOUNT);
    expect(again.reads).toBe(0);
  });

  it("counts a first account that arrives by event before the approval answer", async () => {
    const relay = new Undecided();
    const controller = new WalletController(config, () => relay);
    stops.push(controller.start());
    await controller.pair();
    relay.stored = true;
    relay.connected = true;
    relay.emit("accountsChanged", [ACCOUNT]);
    await settle();
    relay.approve([ACCOUNT]);
    await settle();
    expect(relay.reads).toBe(1);
  });
});
