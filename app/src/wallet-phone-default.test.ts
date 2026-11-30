import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";

// The controller's own device handoff is the connect library's phone check and its
// link opener. Both are replaced here so the wiring is visible without a real phone.
const device = vi.hoisted((): { phone: boolean; opened: string[] } => ({
  phone: true,
  opened: [],
}));
vi.mock("@qrlwallet/connect", async (original) => ({
  ...(await original<typeof import("@qrlwallet/connect")>()),
  isMobileBrowser: () => device.phone,
  attemptWalletRedirect: (uri: string) => {
    device.opened.push(uri);
    return Promise.resolve(true);
  },
}));

const { WalletController } = await import("./wallet");

beforeEach(() => {
  localStorage.clear();
  device.phone = true;
  device.opened = [];
});

describe("the device handoff the page uses by itself", () => {
  it("asks the connect library to open the pairing code when it reports a phone", async () => {
    const relay = new TestWallet();
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    expect(device.opened).toEqual([relay.uri]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    stop();
  });

  it("opens nothing when the connect library reports a desktop browser", async () => {
    device.phone = false;
    const relay = new TestWallet();
    const controller = new WalletController(config, () => relay);
    const stop = controller.start();
    await controller.pair();
    expect(device.opened).toEqual([]);
    expect(controller.getSnapshot().uri).toBe(relay.uri);
    stop();
  });
});
