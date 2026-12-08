import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimCallData, registrationName, type NetworkConfig } from "@qns/sdk";
import {
  ACCOUNT,
  config as plainConfig,
  controllerConfig,
  CONTROLLER,
  MockChain,
  OTHER,
} from "../../sdk/src/__tests__/mockProvider";
import { TestWallet } from "./__tests__/mockWallet";
import { App } from "./App";
import { readPendingClaim, savePendingClaim } from "./storage";
import { WalletController, type WalletProvider } from "./wallet";

beforeEach(() => {
  localStorage.clear();
});
afterEach(cleanup);

async function renderConnected(record: NetworkConfig = controllerConfig, chain = new MockChain()) {
  const controller = new WalletController(record);
  const provider: WalletProvider = {
    request: (args) => chain.request(args),
    listen: () => () => undefined,
  };
  render(<App config={record} provider={chain} controller={controller} />);
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider,
    }),
  );
  await screen.findByText("Ready");
  return { chain, controller };
}

async function search(value = "alice") {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Available", { selector: "dd" });
}
/** The number in the "Wallet approvals" row. */
const approvalCount = (): number => {
  const text = screen.getByText("Wallet approvals").parentElement?.textContent ?? "";
  const match = /^Wallet approvals(\d+) remaining$/.exec(text);
  if (!match) throw new Error(`Unexpected approvals row: ${text}`);
  return Number(match[1]);
};

/** The step list of the claim card: its "Step n of m" lines and the status of each step. */
const stepList = () => ({
  headings: screen.queryAllByText(/^Step \d of \d$/).map((item) => item.textContent),
  statuses: screen
    .queryAllByText("Status")
    .map((item) => item.parentElement?.querySelector("dd")?.textContent),
});

describe("the one-transaction claim on the page", () => {
  it("shows one step and one approval, and claims with one transaction", async () => {
    const { chain } = await renderConnected();
    await search();
    expect(approvalCount()).toBe(1);
    expect(screen.getByText("Set up alice.qrl: 1 wallet approval remaining.")).toBeDefined();
    expect(screen.getAllByText(/^Step \d of 1$/).length).toBeGreaterThan(0);
    expect(screen.queryByText("Choose where records live")).toBeNull();
    expect(screen.getByText(/Registrar controller/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]?.to).toBe(CONTROLLER);
    // The list keeps the plan that ran: one confirmed step with its transaction link.
    expect(stepList()).toEqual({ headings: ["Step 1 of 1"], statuses: ["Done"] });
    expect(screen.queryByText("Skipped")).toBeNull();
    expect(
      screen.getAllByRole("link").filter((link) => link.textContent === "View transaction"),
    ).toHaveLength(1);
    expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
  });

  it("sets the primary name in the same approval when the controller may", async () => {
    const { chain } = await renderConnected();
    await search();
    fireEvent.click(screen.getByLabelText("Use as my primary name"));
    expect(approvalCount()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText(
      "alice.qrl is ready. It resolves to your address and is your primary name.",
    );
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]?.data).toBe(claimCallData("alice", true));
    expect(stepList()).toEqual({ headings: ["Step 1 of 1"], statuses: ["Done"] });
    expect(screen.queryByText("Skipped")).toBeNull();
  });

  it("asks for a second approval for the primary name when the controller may not", async () => {
    const chain = new MockChain();
    chain.primaryGrant = false;
    await renderConnected(controllerConfig, chain);
    await search();
    fireEvent.click(screen.getByLabelText("Use as my primary name"));
    expect(approvalCount()).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText(
      "alice.qrl is ready. It resolves to your address and is your primary name.",
    );
    expect(chain.sent).toHaveLength(2);
    expect(chain.sent[0]?.data).toBe(claimCallData("alice", false));
    expect(stepList()).toEqual({
      headings: ["Step 1 of 2", "Step 2 of 2"],
      statuses: ["Done", "Done"],
    });
    expect(screen.queryByText("Skipped")).toBeNull();
  });

  it("keeps today's steps for a record without the controller", async () => {
    const { chain } = await renderConnected(plainConfig);
    await search();
    fireEvent.click(screen.getByLabelText("Use as my primary name"));
    expect(approvalCount()).toBe(5);
    expect(screen.getByText("Set up alice.qrl: 5 wallet approvals remaining.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText(
      "alice.qrl is ready. It resolves to your address and is your primary name.",
    );
    expect(chain.sent).toHaveLength(5);
  });

  it("falls back to the steps for a name the account already owns", async () => {
    const chain = new MockChain();
    chain.seed("alice", ACCOUNT);
    await renderConnected(controllerConfig, chain);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Owned by you", { selector: "dd" });
    expect(approvalCount()).toBe(3);
    expect(screen.queryByText(/Registrar controller/)).toBeNull();
  });

  it("falls back to the steps for a label the controller refuses", async () => {
    await renderConnected();
    await search("a".repeat(64));
    expect(approvalCount()).toBe(4);
  });

  it("leaves nothing and allows another try when the claim reverts", async () => {
    const chain = new MockChain();
    chain.receiptStatus = "0x0";
    await renderConnected(controllerConfig, chain);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findAllByText("Transaction reverted");
    expect(chain.owners.size).toBe(0);
    expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
    chain.receiptStatus = "0x1";
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Claim name" }).hasAttribute("disabled")).toBe(
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(chain.owners.size).toBe(1);
  });
});

describe("the one request that was open when the page reloaded", () => {
  const saveOpen = (extra: Record<string, unknown> = {}): void => {
    savePendingClaim(controllerConfig, {
      name: "alice.qrl",
      account: ACCOUNT,
      attemptId: "attempt-1",
      update: { step: "claim", status: "unconfirmed", requestId: "abc-5" },
      nonceBaseline: "0x0",
      ...extra,
    });
  };
  async function reopen(net = new TestWallet()) {
    net.connected = true;
    net.stored = true;
    const controller = new WalletController(controllerConfig, () => net);
    render(<App config={controllerConfig} provider={net} controller={controller} />);
    await act(() => controller.pair());
    await screen.findByText("Ready");
    return net;
  }

  it("offers Claim again when the wallet sent nothing, and claims with one transaction", async () => {
    saveOpen();
    const net = await reopen();
    await screen.findByText("Your wallet has not sent this step. You can claim again.");
    fireEvent.click(screen.getByRole("button", { name: "Claim again" }));
    await waitFor(() => {
      expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Claim name" }));
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(net.sent).toHaveLength(1);
  });

  it("settles on a late hash of the controller transaction", async () => {
    const net = new TestWallet();
    const tx = {
      from: ACCOUNT,
      to: CONTROLLER,
      data: claimCallData("alice", false),
      chainId: "0x301824",
      value: "0x0",
    };
    const hash = await net.request({ method: "qrl_sendTransaction", params: [tx] });
    if (typeof hash !== "string") throw new Error("Missing hash");
    net.receiptPending = true;
    saveOpen();
    await reopen(net);
    // The wallet's request is open: the saved claim waits in its box.
    await screen.findByText(/Check the pending transaction for alice.qrl/);
    act(() => {
      net.emit("late_response", { id: "abc-5", method: "qrl_sendTransaction", result: hash });
    });
    await waitFor(() => {
      expect(readPendingClaim(controllerConfig, ACCOUNT)?.update.hash).toBe(hash);
    });
    // The controller call data is recognised, with or without the primary flag.
    net.receiptPending = false;
    fireEvent.click(await screen.findByRole("button", { name: "Check confirmation" }));
    await waitFor(() => {
      expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
    });
    // The recovered claim is one confirmed step with its link.
    await waitFor(() => {
      expect(stepList()).toEqual({ headings: ["Step 1 of 1"], statuses: ["Done"] });
    });
    expect(screen.queryByText("Skipped")).toBeNull();
    expect(
      screen.getAllByRole("link").filter((link) => link.textContent === "View transaction"),
    ).toHaveLength(1);
  });
});

describe("what the finished card may claim", () => {
  const HASH = `0x${"e".repeat(128)}`;
  function claimedByOthers(net: MockChain) {
    const entry = registrationName("alice");
    net.seed("alice", ACCOUNT);
    net.resolvers.set(entry.node, controllerConfig.contracts.QRLPublicResolver ?? "");
    net.addresses.set(entry.node, ACCOUNT);
    net.spellings.set(entry.node, entry.name);
  }
  async function reopen(net: TestWallet) {
    net.connected = true;
    net.stored = true;
    const controller = new WalletController(controllerConfig, () => net);
    render(<App config={controllerConfig} provider={net} controller={controller} />);
    await act(() => controller.pair());
    await screen.findAllByText("Ready");
  }
  const links = () =>
    screen.queryAllByRole("link").filter((link) => link.textContent === "View transaction");

  it("shows a replaced claim as done with no link and keeps the old message", async () => {
    const net = new TestWallet();
    claimedByOthers(net);
    net.confirmedNonce = 1n;
    // The user sped the claim up: the saved hash never landed, another transaction used the nonce.
    savePendingClaim(controllerConfig, {
      name: "alice.qrl",
      account: ACCOUNT,
      attemptId: "attempt-1",
      primary: true,
      update: { step: "claim", status: "unconfirmed", hash: HASH, nonce: "0x0" },
    });
    await reopen(net);
    fireEvent.click(await screen.findByRole("button", { name: "Check confirmation" }));
    await screen.findByText(
      "The saved nonce has been used. Name records were checked; continue from the first incomplete step.",
    );
    expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
    expect(stepList().headings[0]).toBe("Step 1 of 2");
    expect(stepList().statuses[0]).toBe("Done");
    expect(links()).toHaveLength(0);
    expect(screen.queryByText("Skipped")).toBeNull();
  });

  it("shows a claim that no check followed as done with no link when the records say so", async () => {
    const net = new TestWallet();
    claimedByOthers(net);
    savePendingClaim(controllerConfig, {
      name: "alice.qrl",
      account: ACCOUNT,
      attemptId: "attempt-1",
      update: { step: "claim", status: "mismatched", hash: HASH, nonce: "0x0" },
    });
    await reopen(net);
    fireEvent.click(await screen.findByRole("button", { name: "Re-check name state" }));
    await waitFor(() => {
      expect(readPendingClaim(controllerConfig, ACCOUNT)).toBeNull();
    });
    await waitFor(() => {
      expect(stepList()).toEqual({ headings: ["Step 1 of 1"], statuses: ["Done"] });
    });
    expect(links()).toHaveLength(0);
  });

  it("does not show the finished plan to another account, or after a new search", async () => {
    const net = new TestWallet();
    await reopen(net);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(stepList().headings).toEqual(["Step 1 of 1"]);
    // Another account with the same name still selected.
    act(() => {
      net.emit("accountsChanged", [OTHER]);
    });
    await waitFor(() => {
      expect(stepList().headings).not.toEqual(["Step 1 of 1"]);
    });
    expect(screen.queryByText("Done", { selector: "dd" })).toBeNull();
    act(() => {
      net.emit("accountsChanged", [ACCOUNT]);
    });
    await waitFor(() => {
      expect(stepList().headings).not.toEqual(["Step 1 of 1"]);
    });
    // The same name searched again keeps today's view.
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Owned by you", { selector: "dd" });
    expect(stepList().headings).not.toEqual(["Step 1 of 1"]);
  });
});
