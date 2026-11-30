import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT, config } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { APPROVE_CONNECTION, relayStatusText, WalletController } from "./wallet";

const REMEMBERED = `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry ?? ""}`;

beforeEach(() => {
  localStorage.clear();
});

/** A paired wallet whose owner has not answered the account request yet. */
function undecidedWallet() {
  const relay = new TestWallet();
  relay.accounts = [];
  let share: (accounts: string[]) => void = () => undefined;
  let refuse: (error: unknown) => void = () => undefined;
  const answer = relay.request.bind(relay);
  relay.request = (args) =>
    args.method === "qrl_requestAccounts"
      ? new Promise<string[]>((resolve, reject) => {
          share = resolve;
          refuse = reject;
        })
      : answer(args);
  return {
    relay,
    share: (accounts: string[]) => {
      share(accounts);
    },
    refuse: (error: unknown) => {
      refuse(error);
    },
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
}

describe("the status a paired wallet shows", () => {
  it("puts the connect library's status words into the page's wording", () => {
    expect(relayStatusText("connecting", false, true)).toBe("Preparing connection");
    expect(relayStatusText("waiting", false, true)).toBe("Waiting for wallet");
    expect(relayStatusText("key_exchange", false, true)).toBe("Waiting for wallet");
    expect(relayStatusText("reconnecting", true, false)).toBe("Reconnecting");
    expect(relayStatusText("disconnected", false, false)).toBe("Disconnected");
    expect(relayStatusText("connected", false, true)).toBe(APPROVE_CONNECTION);
    expect(relayStatusText("connected", false, false)).toBe("Reconnecting");
    expect(relayStatusText("connected", true, true)).toBe("Connected");
    expect(relayStatusText("connected", true, false)).toBe("Connected");
    expect(relayStatusText("Something new", false, true)).toBe("Something new");
  });

  it("says what it waits for until the wallet has shared an account", async () => {
    const { relay, share } = undecidedWallet();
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
    await settle();
    expect(controller.getSnapshot().status).toBe(APPROVE_CONNECTION);
    expect(controller.getSnapshot().account).toBeNull();
    expect(controller.getSnapshot().uri).toBe(relay.uri);

    share([ACCOUNT]);
    await settle();
    expect(controller.getSnapshot().status).toBe("Connected");
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(controller.getSnapshot().uri).toBeNull();

    // A later status from the library keeps saying connected.
    relay.emit("statusChanged", "connected");
    expect(controller.getSnapshot().status).toBe("Connected");
    stop();
  });

  it("asks for the approval when the pairing is already connected as its code arrives", async () => {
    const { relay, share } = undecidedWallet();
    relay.connected = true;
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    await settle();
    // No status came from the library: the account request itself puts the line up.
    expect(controller.getSnapshot().status).toBe(APPROVE_CONNECTION);
    share([ACCOUNT]);
    await settle();
    expect(controller.getSnapshot().status).toBe("Connected");
    stop();
  });

  it("takes the approval line down when the wallet refuses the account", async () => {
    const { relay, refuse } = undecidedWallet();
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    relay.stored = true;
    relay.connected = true;
    relay.emit("statusChanged", "connected");
    relay.emit("connect");
    await settle();
    expect(controller.getSnapshot().status).toBe(APPROVE_CONNECTION);
    refuse(Object.assign(new Error("User rejected the request"), { code: 4001 }));
    await settle();
    expect(controller.getSnapshot().status).toBe("Disconnected");
    expect(controller.getSnapshot().uri).toBeNull();
    expect(controller.getSnapshot().account).toBeNull();
    expect(controller.getSnapshot().error).not.toBeNull();
    stop();
  });

  it("leaves no approval line when the wallet refuses and the pairing cannot be ended", async () => {
    const { relay, refuse } = undecidedWallet();
    relay.disconnect = () => Promise.reject(new Error("Unable to retire the relay channel"));
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    relay.stored = true;
    relay.connected = true;
    relay.emit("statusChanged", "connected");
    relay.emit("connect");
    await settle();
    refuse(Object.assign(new Error("User rejected the request"), { code: 4001 }));
    await settle();
    expect(controller.getSnapshot().status).toBe("Disconnected");
    expect(controller.getSnapshot().error).not.toBeNull();
    stop();
  });

  it("shows a restored pairing as connected without asking again", async () => {
    localStorage.setItem(REMEMBERED, "relay");
    const relay = new TestWallet();
    relay.stored = true;
    relay.connected = true;
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await settle();
    expect(controller.getSnapshot().status).toBe("Connected");
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    expect(relay.calls.some((item) => item.method === "qrl_requestAccounts")).toBe(false);
    stop();
  });

  it("keeps a restored pairing on Reconnecting while its account is fetched again", async () => {
    localStorage.setItem(REMEMBERED, "relay");
    const { relay, share } = undecidedWallet();
    relay.stored = true;
    relay.connected = true;
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await settle();
    expect(controller.getSnapshot().status).toBe("Reconnecting");
    relay.emit("statusChanged", "connected");
    expect(controller.getSnapshot().status).toBe("Reconnecting");
    share([ACCOUNT]);
    await settle();
    expect(controller.getSnapshot().status).toBe("Connected");
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    stop();
  });
});
