import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT, config } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { APPROVE_CONNECTION, relayStatusText, WalletController } from "./wallet";

const REMEMBERED = `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry ?? ""}`;

beforeEach(() => {
  localStorage.clear();
});

describe("the status a paired wallet shows", () => {
  it("puts the connect library's status words into the page's wording", () => {
    expect(relayStatusText("connecting", false)).toBe("Preparing connection");
    expect(relayStatusText("waiting", false)).toBe("Waiting for wallet");
    expect(relayStatusText("key_exchange", false)).toBe("Waiting for wallet");
    expect(relayStatusText("reconnecting", true)).toBe("Reconnecting");
    expect(relayStatusText("disconnected", false)).toBe("Disconnected");
    expect(relayStatusText("connected", false)).toBe(APPROVE_CONNECTION);
    expect(relayStatusText("connected", true)).toBe("Connected");
    expect(relayStatusText("Something new", false)).toBe("Something new");
  });

  it("says what it waits for until the wallet has shared an account", async () => {
    const relay = new TestWallet();
    relay.accounts = [];
    let share: (accounts: string[]) => void = () => undefined;
    const answer = relay.request.bind(relay);
    relay.request = (args) =>
      args.method === "qrl_requestAccounts"
        ? new Promise<string[]>((resolve) => {
            share = resolve;
          })
        : answer(args);
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    relay.emit("statusChanged", "waiting");
    expect(controller.getSnapshot().status).toBe("Waiting for wallet");
    relay.emit("statusChanged", "key_exchange");
    expect(controller.getSnapshot().status).toBe("Waiting for wallet");

    // The wallet accepted the pairing. Its owner has not shared an account yet.
    relay.stored = true;
    relay.connected = true;
    relay.emit("statusChanged", "connected");
    expect(controller.getSnapshot().status).toBe(APPROVE_CONNECTION);
    expect(controller.getSnapshot().account).toBeNull();
    relay.emit("connect");
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe(APPROVE_CONNECTION);
    expect(controller.getSnapshot().account).toBeNull();
    expect(controller.getSnapshot().uri).toBe(relay.uri);

    share([ACCOUNT]);
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe("Connected");
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(controller.getSnapshot().uri).toBeNull();

    // A later status from the library keeps saying connected.
    relay.emit("statusChanged", "connected");
    expect(controller.getSnapshot().status).toBe("Connected");
    stop();
  });

  it("shows a restored pairing as connected without asking again", async () => {
    localStorage.setItem(REMEMBERED, "relay");
    const relay = new TestWallet();
    relay.stored = true;
    relay.connected = true;
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe("Connected");
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(relay.calls.some((item) => item.method === "qrl_requestAccounts")).toBe(false);
    stop();
  });
});
