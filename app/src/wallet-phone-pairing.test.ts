import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT, config, OTHER } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { TAP_WINDOW_MS, WalletController, type PhoneHandoff } from "./wallet";

const REMEMBERED = `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry ?? ""}`;

/** A stand-in for the device: records every link the page asked it to open. */
function device(isPhone: boolean, open?: (uri: string) => Promise<boolean>) {
  const opened: string[] = [];
  const phone: PhoneHandoff = {
    isPhone: () => isPhone,
    open: (uri) => {
      opened.push(uri);
      return open ? open(uri) : Promise.resolve(false);
    },
  };
  return { phone, opened };
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A relay whose pairing code arrives when the test says so. */
function slowRelay() {
  const relay = new TestWallet();
  let release: (uri: string) => void = () => undefined;
  relay.getConnectionURI = () =>
    new Promise<string>((resolve) => {
      release = resolve;
    });
  return {
    relay,
    arrive: () => {
      release(relay.uri);
    },
  };
}

describe("pairing on the phone that holds the wallet", () => {
  it("opens the wallet app once with the pairing code and keeps the dialog as the way in", async () => {
    const relay = new TestWallet();
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await controller.pair();
    expect(opened).toEqual([relay.uri]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    expect(controller.getSnapshot().status).toBe("Waiting for wallet");
    expect(controller.getSnapshot().busy).toBe(false);
    stop();
  });

  it("opens the wallet app again for a new connection, with the new code", async () => {
    const relay = new TestWallet();
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await controller.pair();
    await controller.pair(true);
    expect(opened).toEqual([relay.uri, `${relay.uri}-fresh`]);
    expect(controller.getSnapshot().uri).toBe(`${relay.uri}-fresh`);
    stop();
  });

  it("opens nothing in a desktop browser", async () => {
    const relay = new TestWallet();
    const { phone, opened } = device(false);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await controller.pair();
    await controller.pair(true);
    expect(opened).toEqual([]);
    expect(controller.getSnapshot().uri).toBe(`${relay.uri}-fresh`);
    stop();
  });

  it("opens nothing when the page loads with a remembered pairing", async () => {
    localStorage.setItem(REMEMBERED, "relay");
    const relay = new TestWallet();
    relay.stored = true;
    relay.connected = true;
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await Promise.resolve();
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    relay.emit("disconnect");
    relay.emit("connect");
    await Promise.resolve();
    expect(opened).toEqual([]);
    stop();
  });

  it("opens nothing when the page loads with a remembered pairing the wallet has left", async () => {
    localStorage.setItem(REMEMBERED, "relay");
    const relay = new TestWallet();
    relay.stored = true;
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe("Reconnecting");
    expect(opened).toEqual([]);
    stop();
  });

  it("opens nothing after the controller stopped while the code was prepared", async () => {
    const relay = new TestWallet();
    let release: (uri: string) => void = () => undefined;
    relay.getConnectionURI = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    const pairing = controller.pair();
    await Promise.resolve();
    stop();
    release(relay.uri);
    await pairing;
    expect(opened).toEqual([]);
    expect(controller.getSnapshot().uri).toBeNull();
  });

  it("does not let another wallet choice in while the code is prepared", async () => {
    const relay = new TestWallet();
    let release: (uri: string) => void = () => undefined;
    relay.getConnectionURI = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    const pairing = controller.pair();
    await Promise.resolve();
    const extension = new TestWallet();
    extension.accounts = [OTHER];
    await controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: extension,
    });
    expect(controller.getSnapshot().transport).toBeNull();
    release(relay.uri);
    await pairing;
    expect(opened).toEqual([relay.uri]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    stop();
  });

  it("opens nothing when the code arrives while the page is hidden", async () => {
    const { relay, arrive } = slowRelay();
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    const pairing = controller.pair();
    await Promise.resolve();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    arrive();
    await pairing;
    expect(opened).toEqual([]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    expect(controller.getSnapshot().status).toBe("Waiting for wallet");
    stop();
  });

  it("opens nothing when the code arrives after the browser stopped counting the tap", async () => {
    vi.useFakeTimers();
    const { relay, arrive } = slowRelay();
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    const pairing = controller.pair();
    await Promise.resolve();
    vi.advanceTimersByTime(TAP_WINDOW_MS + 1);
    arrive();
    await pairing;
    expect(opened).toEqual([]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    stop();
  });

  it("opens the wallet app when the code arrives just inside the tap window", async () => {
    vi.useFakeTimers();
    const { relay, arrive } = slowRelay();
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    const pairing = controller.pair();
    await Promise.resolve();
    vi.advanceTimersByTime(TAP_WINDOW_MS);
    arrive();
    await pairing;
    expect(opened).toEqual([relay.uri]);
    stop();
  });

  it("keeps the pairing when the device cannot be asked at all", async () => {
    for (const phone of [
      {
        isPhone: (): boolean => {
          throw new Error("no device");
        },
        open: () => Promise.resolve(false),
      },
      {
        isPhone: () => true,
        open: (): Promise<boolean> => {
          throw new Error("no opener");
        },
      },
    ] satisfies PhoneHandoff[]) {
      localStorage.clear();
      const relay = new TestWallet();
      const controller = new WalletController(config, () => relay, phone);
      const stop = controller.start();
      await controller.pair();
      expect(controller.getSnapshot().uri).toBe(relay.uri);
      expect(controller.getSnapshot().error).toBeNull();
      expect(relay.disconnected).toBe(0);
      stop();
    }
  });

  it("opens only the wallet's own link scheme", async () => {
    const relay = new TestWallet();
    relay.uri = "https://example.invalid/pair?q=fixture";
    const { phone, opened } = device(true);
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await controller.pair();
    expect(opened).toEqual([]);
    stop();
  });

  it("keeps the pairing when the device refuses the link", async () => {
    const relay = new TestWallet();
    const { phone, opened } = device(true, () => Promise.reject(new Error("blocked")));
    const controller = new WalletController(config, () => relay, phone);
    const stop = controller.start();
    await controller.pair();
    await Promise.resolve();
    expect(opened).toEqual([relay.uri]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    expect(controller.getSnapshot().error).toBeNull();
    relay.stored = true;
    relay.connected = true;
    relay.emit("connect");
    await Promise.resolve();
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
    stop();
  });
});
