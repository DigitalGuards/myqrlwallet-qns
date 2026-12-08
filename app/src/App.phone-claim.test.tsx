import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registrationTransaction, type RpcProvider } from "@qns/sdk";
import { ACCOUNT, config as localConfig } from "../../sdk/src/__tests__/mockProvider";
import { deferred } from "./__tests__/mockExtension";
import { TestWallet } from "./__tests__/mockWallet";
import { App, RECHECK_INTERVAL_MS } from "./App";
import { isRecord } from "./rpc";
import { readPendingClaim, savePendingClaim } from "./storage";
import { approvals, WalletController, type PhoneHandoff } from "./wallet";

const GENESIS = `0x${"a".repeat(128)}`;
const config = { ...localConfig, genesisHash: GENESIS };
const HASH = `0x${"d".repeat(128)}`;

/** One chain, seen through two doors: the page's own node and the paired wallet. */
class Net extends TestWallet {
  walletCalls: string[] = [];
  genesisReads = 0;
  muteGenesis = false;
  /** Holds the transaction request until the test answers it. */
  gate: ReturnType<typeof deferred<unknown>> | null = null;
  readNode(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_getBlockByNumber") return Promise.resolve({ hash: GENESIS });
    return super.request(args);
  }
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    this.walletCalls.push(args.method);
    if (args.method === "qrl_getBlockByNumber") {
      this.genesisReads++;
      return this.muteGenesis ? new Promise(() => undefined) : this.readNode(args);
    }
    if (args.method === "qrl_sendTransaction" && this.gate) {
      const gate = this.gate;
      return gate.promise.then((value) => {
        if (isRecord(value) && "throwThis" in value) throw value.throwThis;
        return value === "send" ? this.readNode(args) : value;
      });
    }
    return this.readNode(args);
  }
}

function phone(isPhone: boolean) {
  const opened: string[] = [];
  const handoff: PhoneHandoff = {
    isPhone: () => isPhone,
    open: (uri) => {
      opened.push(uri);
      return Promise.resolve(true);
    },
  };
  return { handoff, opened };
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(cleanup);

async function mount(net: Net, isPhone = true) {
  net.connected = true;
  net.stored = true;
  const { handoff, opened } = phone(isPhone);
  const controller = new WalletController(config, () => net, handoff);
  const page: RpcProvider = { request: (args) => net.readNode(args) };
  render(<App config={config} provider={page} controller={controller} />);
  await act(() => controller.pair());
  await screen.findByText("Ready");
  await waitFor(() => {
    expect(controller.getSnapshot().account).toBe(ACCOUNT);
  });
  return { controller, opened };
}

async function search(value = "alice") {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Available", { selector: "dd" });
}
const claimButton = () => screen.getByRole("button", { name: "Claim name" });

describe("one wallet message per step", () => {
  it("sends no wallet request besides the transaction once the pairing is checked", async () => {
    const net = new Net();
    await mount(net);
    expect(net.genesisReads).toBe(1);
    await search();
    net.walletCalls.length = 0;
    fireEvent.click(claimButton());
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(net.sent).toHaveLength(4);
    expect(net.genesisReads).toBe(1);
    expect(net.walletCalls.filter((method) => method === "qrl_sendTransaction")).toHaveLength(4);
    expect(
      net.walletCalls.filter(
        (method) => !["qrl_sendTransaction", "qrl_chainId", "qrl_accounts"].includes(method),
      ),
    ).toEqual([]);
  });
});

describe("taking a phone user to the wallet", () => {
  it("shows a link to the wallet app while a step waits for approval", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    const link = await screen.findByRole("link", { name: "Open your wallet" });
    expect(link.getAttribute("href")).toBe("qrlconnect://?wake=channel-1");
    net.gate.resolve("send");
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Open your wallet" })).toBeNull();
    });
  });

  it("shows no link on a desktop page", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net, false);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    expect(screen.queryByRole("link", { name: "Open your wallet" })).toBeNull();
  });
});

describe("no dead ends", () => {
  it("lets the user stop waiting for the wallet and settles a late hash", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    expect(screen.getByRole("button", { name: "Search" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Re-check name state" })).toBeDefined();
    net.gate.resolve(HASH);
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.update.hash).toBe(HASH);
    });
  });

  it("clears the saved request when a stopped request is declined later", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
    act(() => {
      net.gate?.resolve(Promise.reject(Object.assign(new Error("No"), { code: 4001 })));
    });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    });
  });

  it("does not leave the claim stuck when the sleeping wallet cannot answer the check", async () => {
    const net = new Net();
    net.present = false;
    net.muteGenesis = true;
    await mount(net);
    expect(net.genesisReads).toBe(0);
    await search();
    fireEvent.click(claimButton());
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Claim in progress..." })).toBeDefined();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    await waitFor(() => {
      expect(claimButton().hasAttribute("disabled")).toBe(false);
    });
    expect(net.sent).toHaveLength(0);
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
  });

  it("keeps the request id on the saved claim and the nonce before the send", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    act(() => {
      net.emit("request_id", "abc-5");
    });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.update.requestId).toBe("abc-5");
    });
    expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBe("0x0");
  });
});

describe("stopped and failing requests", () => {
  async function stopped() {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    return net;
  }
  async function stoppedWithController() {
    const net = new Net();
    net.gate = deferred<unknown>();
    const { controller } = await mount(net);
    const reload = vi.spyOn(controller, "reloadPage").mockImplementation(() => undefined);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText(/Your wallet has not answered the earlier request/);
    return { net, reload };
  }

  it("offers a page reload while the stopped request is unanswered, and keeps the claim", async () => {
    const { reload } = await stoppedWithController();
    expect(screen.queryByRole("button", { name: "Claim again" })).toBeNull();
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload this page" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("takes the approval hint down when the user stops waiting and when the claim is discarded", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    const { controller } = await mount(net);
    vi.spyOn(controller, "reloadPage").mockImplementation(() => undefined);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    // This test's wallet is a mock, so it counts the open request itself.
    void approvals.track(() => new Promise<never>(() => undefined));
    expect(approvals.pending()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    expect(approvals.pending()).toBe(false);
  });

  it("keeps the primary tick when a stopped request is declined after a re-check", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(screen.getByLabelText("Use as my primary name"));
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBe("0x0");
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText(/Stopped waiting for your wallet/);
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText(/Your wallet has not answered the earlier request/);
    await act(async () => {
      net.gate?.resolve({ throwThis: { code: 4001, message: "User rejected" } });
      await Promise.resolve();
    });
    await screen.findByText("Ready. You can send this step again.");
    const tick = screen.getByLabelText("Use as my primary name");
    expect(tick instanceof HTMLInputElement && tick.checked).toBe(true);
    await waitFor(() => {
      expect(claimButton().hasAttribute("disabled")).toBe(false);
    });
    expect(screen.getByText("Wallet approvals").parentElement?.textContent).toContain("5");
  });

  it("reloads the page after discarding in that state", async () => {
    const { reload } = await stoppedWithController();
    fireEvent.click(screen.getByRole("button", { name: "Discard pending state" }));
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload when discarding with no unanswered request", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    const { controller } = await mount(net);
    const reload = vi.spyOn(controller, "reloadPage").mockImplementation(() => undefined);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    act(() => {
      net.emit("accountsChanged", [`Q${"b".repeat(128)}`]);
    });
    act(() => {
      net.emit("accountsChanged", [ACCOUNT]);
    });
    await screen.findByRole("button", { name: "Discard pending state" });
    fireEvent.click(screen.getByRole("button", { name: "Discard pending state" }));
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps the saved request when a stopped request ends without an answer from the wallet", async () => {
    const net = await stopped();
    await act(async () => {
      net.gate?.resolve(Promise.reject(new Error("Request timeout: qrl_sendTransaction")));
      await Promise.resolve();
    });
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
  });

  it("withholds Claim again while the stopped request is still open", async () => {
    const net = await stopped();
    await screen.findByRole("button", { name: "Re-check name state" });
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText(
      "Your wallet has not answered the earlier request. If it shows the request, answer or reject it there. If it shows nothing, reload this page. Your claim is kept.",
    );
    expect(screen.queryByRole("button", { name: "Claim again" })).toBeNull();
    await act(async () => {
      net.gate?.resolve(Promise.reject(Object.assign(new Error("No"), { code: 4001 })));
      await Promise.resolve();
    });
  });

  it("settles a stopped request on the wallet's refusal for missing funds", async () => {
    const net = await stopped();
    act(() => {
      net.gate?.resolve({
        throwThis: { code: -32000, message: "Insufficient funds for the network fee" },
      });
    });
    // The page draws the wallet's words after React has handled the answer, which is later than
    // the saved claim going away: wait for the text, then look at the saved claim.
    await screen.findByText("Insufficient funds for the network fee");
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
  });

  it("leaves the saved request when the library ends a stopped request with a text code", async () => {
    const net = await stopped();
    await act(async () => {
      net.gate?.resolve({ throwThis: { code: "response_lost", message: "Answer lost" } });
      await Promise.resolve();
    });
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
  });

  it("offers Claim again after an account switch aborted a request that no stop left open", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBe("0x0");
    });
    act(() => {
      net.emit("accountsChanged", [`Q${"b".repeat(128)}`]);
    });
    await waitFor(() => {
      expect(screen.queryByText("Claim in progress...")).toBeNull();
    });
    act(() => {
      net.emit("accountsChanged", [ACCOUNT]);
    });
    await screen.findByText(/Check the pending transaction for alice.qrl/);
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByRole("button", { name: "Claim again" });
  });

  it("says the check was stopped when no request was out yet", async () => {
    const net = new Net();
    net.present = false;
    net.muteGenesis = true;
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    fireEvent.click(await screen.findByRole("button", { name: "Stop waiting" }));
    await screen.findAllByText("Stopped waiting for your wallet. You can start the claim again.");
    expect(screen.queryByText(/Re-check name state/)).toBeNull();
  });

  it("reads a decline that arrives as a plain object", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    act(() => {
      // Some wallets answer with a plain object, which the page must read like an Error.
      net.gate?.resolve({ throwThis: { code: 4001, message: "User rejected" } });
    });
    await screen.findAllByText("Request declined in your wallet. You can continue when ready.");
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    expect(screen.queryByText(/Check the pending transaction/)).toBeNull();
  });
});

describe("the first claim with a wallet that has no remembered check", () => {
  it("does not hold the claim button while a present wallet is slow", async () => {
    const net = new Net();
    net.muteGenesis = true;
    await mount(net);
    await search();
    expect(net.genesisReads).toBe(1);
    expect(claimButton().hasAttribute("disabled")).toBe(false);
  });

  it("brings the wallet forward once and shows the link while it waits", async () => {
    const net = new Net();
    net.present = false;
    net.muteGenesis = true;
    const { opened } = await mount(net);
    await search();
    fireEvent.click(claimButton());
    const link = await screen.findByRole("link", { name: "Open your wallet" });
    expect(link.getAttribute("href")).toBe("qrlconnect://?wake=channel-1");
    // The first address is the pairing code that mount() opened; the second is the wake.
    expect(opened.filter((uri) => uri.startsWith("qrlconnect://?wake="))).toEqual([
      "qrlconnect://?wake=channel-1",
    ]);
  });
});

describe("a request that was open when the page reloaded", () => {
  it("settles an answer that comes before the claim is restored, after a reload", async () => {
    // First page load: the request goes out and its id is saved with the claim.
    const first = new Net();
    first.gate = deferred<unknown>();
    await mount(first);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    act(() => {
      first.emit("request_id", "abc-9");
    });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.update.requestId).toBe("abc-9");
    });
    cleanup();
    // Second page load: the answer arrives while no account is restored yet.
    const second = new Net();
    localStorage.setItem(`qns:wallet:${config.chainId}:${config.contracts.QNSRegistry}`, "relay");
    second.stored = true;
    const { handoff } = phone(true);
    const controller = new WalletController(config, () => second, handoff);
    render(
      <App
        config={config}
        provider={{ request: (args) => second.readNode(args) }}
        controller={controller}
      />,
    );
    act(() => {
      second.emit("late_response", { id: "abc-9", method: "qrl_sendTransaction", result: HASH });
    });
    second.connected = true;
    act(() => {
      second.emit("connect");
    });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.update.hash).toBe(HASH);
    });
    // The hash is followed at once, and nothing on the page contradicts "Sent".
    await screen.findByText("Sent (waiting for the next block, about a minute)", {
      selector: "dd",
    });
    expect(screen.queryByText(/Confirmation is still pending/)).toBeNull();
  });

  function saveOpen(extra: Record<string, unknown> = {}) {
    savePendingClaim(config, {
      name: "alice.qrl",
      account: ACCOUNT,
      attemptId: "attempt-1",
      primary: true,
      update: { step: "register", status: "unconfirmed", requestId: "abc-5" },
      ...extra,
    });
  }
  async function reopen(net = new Net()) {
    await mount(net);
    await screen.findByText(/Check the pending transaction for alice.qrl/);
    return net;
  }

  it("settles on a late decline and says so", async () => {
    saveOpen();
    const net = await reopen();
    act(() => {
      net.emit("late_response", {
        id: "abc-5",
        method: "qrl_sendTransaction",
        error: { code: 4001, message: "User rejected" },
      });
    });
    await screen.findByText("Ready. You can send this step again.");
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    expect(screen.queryByText(/Check the pending transaction/)).toBeNull();
    // The name's card stays and the claim can start again, with the primary tick kept.
    await screen.findByText("Available", { selector: "dd" });
    const tick = screen.getByLabelText("Use as my primary name");
    expect(tick instanceof HTMLInputElement && tick.checked).toBe(true);
    await waitFor(() => {
      expect(claimButton().hasAttribute("disabled")).toBe(false);
    });
  });

  it("keeps the claim when the answer carries no wallet code", async () => {
    saveOpen();
    const net = await reopen();
    act(() => {
      net.emit("late_response", {
        id: "abc-5",
        method: "qrl_sendTransaction",
        error: { code: "relay_error", message: "Relay dropped the request" },
      });
    });
    await Promise.resolve();
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
    expect(screen.queryByText("Relay dropped the request")).toBeNull();
  });

  it("shows Claim again with the earlier-request sentence while the library still lists the request", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    localStorage.setItem(
      `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry}:session:inflight`,
      JSON.stringify([{ id: "abc-5", method: "qrl_sendTransaction", ts: Date.now() }]),
    );
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByRole("button", { name: "Claim again" });
    expect(
      screen.getByText("If your wallet still shows the earlier request, reject it there first."),
    ).toBeDefined();
  });

  it("shows Claim again without the sentence when the library no longer lists the request", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByRole("button", { name: "Claim again" });
    expect(screen.queryByText(/earlier request, reject it there first/)).toBeNull();
  });

  it("settles on a late error with the wallet's own words", async () => {
    saveOpen();
    const net = await reopen();
    act(() => {
      net.emit("late_response", {
        id: "abc-5",
        method: "qrl_sendTransaction",
        error: { code: -32000, message: "Insufficient funds for the network fee" },
      });
    });
    await screen.findByText("Insufficient funds for the network fee");
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
  });

  it("records a late hash and offers the confirmation check", async () => {
    saveOpen();
    const net = await reopen();
    act(() => {
      net.emit("late_response", { id: "abc-5", method: "qrl_sendTransaction", result: HASH });
    });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.update.hash).toBe(HASH);
    });
    expect(screen.getByRole("button", { name: "Check confirmation" })).toBeDefined();
  });

  it("checks a recorded hash by itself and moves on when it is confirmed", async () => {
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "Date"],
      shouldAdvanceTime: true,
    });
    try {
      const net = new Net();
      const hash = await net.request({
        method: "qrl_sendTransaction",
        params: [registrationTransaction("alice", ACCOUNT, "register", config)],
      });
      if (typeof hash !== "string") throw new Error("Missing hash");
      net.receiptPending = true;
      saveOpen({ update: { step: "register", status: "unconfirmed", requestId: "abc-5", hash } });
      await reopen(net);
      const receipts = () =>
        net.calls.filter((call) => call.method === "qrl_getTransactionReceipt").length;
      const before = receipts();
      await act(async () => {
        vi.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
        await vi.waitFor(() => {
          expect(receipts()).toBeGreaterThan(before);
        });
      });
      // Still unconfirmed: no sentence contradicts the step's own status.
      expect(screen.queryByText(/Confirmation is still pending/)).toBeNull();
      expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
      net.receiptPending = false;
      await act(async () => {
        vi.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
        await vi.waitFor(() => {
          expect(readPendingClaim(config, ACCOUNT)).toBeNull();
        });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-checks a saved request without a hash by itself after a reload", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    localStorage.setItem(
      `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry}:session:inflight`,
      JSON.stringify([{ id: "abc-5", method: "qrl_sendTransaction", ts: Date.now() }]),
    );
    await reopen();
    await screen.findByText("Your wallet has not sent this step. You can claim again.");
    expect(screen.getByRole("button", { name: "Claim again" })).toBeDefined();
    expect(
      screen.getByText("If your wallet still shows the earlier request, reject it there first."),
    ).toBeDefined();
  });

  it("re-checks by itself after a wallet error that is not a decline", async () => {
    const net = new Net();
    net.gate = deferred<unknown>();
    await mount(net);
    await search();
    fireEvent.click(claimButton());
    await screen.findByText("Approve in your wallet now", { selector: "dd" });
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBe("0x0");
    });
    act(() => {
      net.gate?.resolve({
        throwThis: {
          code: -32603,
          message: "Transaction failed: Insufficient funds for this transaction.",
        },
      });
    });
    await screen.findByText("Your wallet has not sent this step. You can claim again.");
    expect(screen.getByRole("button", { name: "Claim again" })).toBeDefined();
  });

  it("reads the name again when a transaction answer arrives for a discarded claim", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    const net = await reopen();
    await screen.findByRole("button", { name: "Claim again" });
    fireEvent.click(screen.getByRole("button", { name: "Claim again" }));
    await screen.findByText("Available", { selector: "dd" });
    net.seed("alice", ACCOUNT);
    act(() => {
      net.emit("late_response", { id: "abc-5", method: "qrl_sendTransaction", result: HASH });
    });
    await screen.findByText("Owned by you", { selector: "dd" });
  });

  it("ignores an answer to another request", async () => {
    saveOpen();
    const net = await reopen();
    act(() => {
      net.emit("late_response", {
        id: "other-1",
        method: "qrl_sendTransaction",
        error: { code: 4001, message: "No" },
      });
    });
    await Promise.resolve();
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
  });

  it("says the wallet sent nothing when the nonce has not moved, and offers a clean way back", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText("Your wallet has not sent this step. You can claim again.");
    expect(readPendingClaim(config, ACCOUNT)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Claim again" }));
    await screen.findByText("Ready. You can send this step again.");
    expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    // The primary-name choice made before the reload is kept.
    const tick = screen.getByLabelText("Use as my primary name");
    expect(tick instanceof HTMLInputElement && tick.checked).toBe(true);
    await waitFor(() => {
      expect(claimButton().hasAttribute("disabled")).toBe(false);
    });
  });

  it("finishes without a warning when the nonce moved and the step's result is on chain", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    const net = new Net();
    net.confirmedNonce = 1n;
    net.seed("alice", ACCOUNT);
    await mount(net);
    // The page checks by itself.
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Claim again" })).toBeNull();
    expect(screen.queryByText(/replaced|cancelled|Another transaction/)).toBeNull();
  });

  it("says in neutral words that the step can be sent again when the nonce moved and the result is missing", async () => {
    saveOpen({ nonceBaseline: "0x0" });
    const net = new Net();
    net.confirmedNonce = 1n;
    await reopen(net);
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText(
      "Another transaction from this account was mined, and this step is not done. You can send it again.",
    );
    expect(screen.getByRole("button", { name: "Claim again" })).toBeDefined();
    expect(screen.queryByText(/replaced or cancelled/)).toBeNull();
  });

  it("keeps the earlier check for a request without a baseline", async () => {
    saveOpen();
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: "Re-check name state" }));
    await screen.findByText(
      "Confirmation is still pending. Re-check name state or discard pending state to continue.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Discard pending state" }));
    await waitFor(() => {
      expect(readPendingClaim(config, ACCOUNT)).toBeNull();
    });
    const tick = screen.getByLabelText("Use as my primary name");
    expect(tick instanceof HTMLInputElement && tick.checked).toBe(true);
  });
});
