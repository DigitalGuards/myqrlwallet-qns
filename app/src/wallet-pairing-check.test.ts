import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenesisMismatchError } from "@qns/sdk";
import { ACCOUNT, config as localConfig, OTHER } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { GENESIS_DEADLINE_MS, WalletController, WalletUnansweredError } from "./wallet";

const GENESIS = `0x${"a".repeat(64)}`;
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
    wrong.genesis = `0x${"b".repeat(64)}`;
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
