import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { config } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { WalletController } from "./wallet";

const sessionKey = `qns:wallet:${String(config.chainId)}:${config.contracts.QNSRegistry ?? ""}:session`;

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A relay that holds a stored session the relay server no longer accepts. */
class RefusedRelay extends TestWallet {
  retired = 0;
  override getConnectionURI(): Promise<string> {
    return Promise.reject(new Error("dApp public key required for this channel"));
  }
  override newConnection(): Promise<string> {
    return Promise.reject(new Error("dApp public key required for this channel"));
  }
  override disconnect(): Promise<void> {
    this.retired++;
    return Promise.reject(new Error("Unable to retire the relay channel"));
  }
}

class StalledRelay extends TestWallet {
  override getConnectionURI(): Promise<string> {
    return new Promise(() => {
      // Never settles: the relay neither accepts nor refuses.
    });
  }
}

function controllerWith(relays: TestWallet[]) {
  const made: TestWallet[] = [];
  const controller = new WalletController(config, () => {
    const next = relays[made.length];
    if (!next) throw new Error("No relay left");
    made.push(next);
    return next;
  });
  return { controller, made };
}

it("starts a new pairing in one click when the stored session is refused and cannot be retired", async () => {
  const refused = new RefusedRelay();
  const fresh = new TestWallet();
  localStorage.setItem(sessionKey, "stale session");
  localStorage.setItem(`${sessionKey}:inflight`, "stale requests");
  const { controller, made } = controllerWith([refused, fresh]);
  const stop = controller.start();
  await controller.pair();
  expect(made).toEqual([refused, fresh]);
  expect(controller.getSnapshot()).toMatchObject({
    uri: fresh.uri + "-fresh",
    status: "Waiting for wallet",
    busy: false,
    error: null,
  });
  expect(refused.retired).toBe(1);
  expect(localStorage.getItem(sessionKey)).toBeNull();
  expect(localStorage.getItem(`${sessionKey}:inflight`)).toBeNull();
  stop();
});

it("does not wait forever for a relay that never answers", async () => {
  vi.useFakeTimers();
  const fresh = new TestWallet();
  localStorage.setItem(sessionKey, "stale session");
  const { controller, made } = controllerWith([new StalledRelay(), fresh]);
  const pairing = controller.pair();
  expect(controller.getSnapshot()).toMatchObject({ status: "Preparing connection", busy: true });
  await vi.advanceTimersByTimeAsync(20_001);
  await pairing;
  expect(made).toHaveLength(2);
  expect(controller.getSnapshot()).toMatchObject({ status: "Waiting for wallet", busy: false });
  expect(localStorage.getItem(sessionKey)).toBeNull();
});

it("leaves a working Connect wallet behind when both attempts fail", async () => {
  const { controller, made } = controllerWith([
    new RefusedRelay(),
    new RefusedRelay(),
    new TestWallet(),
  ]);
  localStorage.setItem(sessionKey, "stale session");
  await controller.pair();
  expect(made).toHaveLength(2);
  expect(controller.getSnapshot()).toMatchObject({
    error: "dApp public key required for this channel",
    busy: false,
    status: "Disconnected",
    transport: null,
    uri: null,
  });
  expect(localStorage.getItem(sessionKey)).toBeNull();
  // The next click works.
  await controller.pair();
  expect(made).toHaveLength(3);
  expect(controller.getSnapshot()).toMatchObject({
    uri: made[2]?.uri,
    status: "Waiting for wallet",
    error: null,
  });
});

it("keeps a stored session that restores, and pairs on the same relay", async () => {
  const relay = new TestWallet();
  const { controller, made } = controllerWith([relay]);
  localStorage.setItem(sessionKey, "kept");
  await controller.pair();
  expect(made).toEqual([relay]);
  expect(controller.getSnapshot().uri).toBe(relay.uri);
  expect(localStorage.getItem(sessionKey)).toBe("kept");
});

const choiceKey = sessionKey.slice(0, -":session".length);

it("returns to a plain disconnected state when the relay refuses the rejoin of a stored session", async () => {
  localStorage.setItem(choiceKey, "relay");
  const stale = new TestWallet();
  stale.stored = true;
  const fresh = new TestWallet();
  const { controller, made } = controllerWith([stale, fresh]);
  const stop = controller.start();
  expect(controller.getSnapshot().status).toBe("Reconnecting");
  // The SDK reports the refusal as a disconnect before any connect.
  stale.stored = true;
  stale.emit("disconnect");
  await vi.waitFor(() => {
    expect(controller.getSnapshot().status).toBe("Disconnected");
  });
  expect(controller.getSnapshot()).toMatchObject({ account: null, transport: null, busy: false });
  expect(stale.disconnected).toBe(1);
  expect(localStorage.getItem(choiceKey)).toBeNull();
  // One click on Connect wallet works.
  await controller.pair();
  expect(made).toEqual([stale, fresh]);
  expect(controller.getSnapshot()).toMatchObject({ uri: fresh.uri, status: "Waiting for wallet" });
  stop();
});

it("still returns to disconnected when the refused session cannot be retired", async () => {
  localStorage.setItem(choiceKey, "relay");
  const stale = new RefusedRelay();
  stale.stored = true;
  const fresh = new TestWallet();
  const { controller } = controllerWith([stale, fresh]);
  const stop = controller.start();
  stale.emit("disconnect");
  await vi.waitFor(() => {
    expect(controller.getSnapshot().status).toBe("Disconnected");
  });
  expect(stale.retired).toBe(1);
  expect(controller.getSnapshot().error).toBeNull();
  await controller.pair();
  expect(controller.getSnapshot()).toMatchObject({ uri: fresh.uri, error: null });
  stop();
});

it("keeps the wallet-away state for a session that was accepted first", async () => {
  localStorage.setItem(choiceKey, "relay");
  const relay = new TestWallet();
  relay.stored = true;
  const { controller } = controllerWith([relay]);
  const stop = controller.start();
  relay.connected = true;
  relay.emit("connect");
  await Promise.resolve();
  relay.emit("disconnect");
  expect(controller.getSnapshot().status).toContain("Wallet away");
  expect(relay.disconnected).toBe(0);
  stop();
});
