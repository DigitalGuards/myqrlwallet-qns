import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT,
  config as plainConfig,
  CONTROLLER,
  controllerConfig,
  MockChain,
  OTHER,
} from "../../sdk/src/__tests__/mockProvider";
import { registrationName, type NetworkConfig } from "@qns/sdk";
import { selector } from "../../sdk/src/abi";
import { App } from "./App";
import { resolveSite } from "./site";
import { savePendingClaim } from "./storage";
import { TestWallet } from "./__tests__/mockWallet";
import { WalletController } from "./wallet";

const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(() => {
  if (scrollIntoView)
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  cleanup();
  vi.unstubAllGlobals();
});

async function mount(
  record: NetworkConfig,
  connected: boolean,
  chain = new MockChain(),
  dedicated = false,
) {
  const controller = new WalletController(record);
  const site = dedicated ? resolveSite("dotqrl") : undefined;
  render(
    <App config={record} provider={chain} controller={controller} {...(site ? { site } : {})} />,
  );
  const connect = () =>
    act(() =>
      controller.connectExtension({
        id: "com.qrlwallet.extension",
        name: "MyQRLWallet Extension",
        provider: {
          request: (args) => chain.request(args),
          listen: () => () => undefined,
        },
      }),
    );
  if (connected) await connect();
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Search" }).hasAttribute("disabled")).toBe(true);
  });
  return { chain, controller, connect };
}

async function search(value = "alice") {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
  const button = screen.getByRole("button", { name: "Search" });
  await waitFor(() => {
    expect(button.hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(button);
  await screen.findByText("Availability");
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected the element to exist");
  return value;
}

const stepHeadings = () => screen.queryAllByText(/^Step \d of \d$/).map((item) => item.textContent);
const summary = () => document.querySelector(".claim-summary")?.textContent;
const actionButtons = () =>
  screen
    .queryAllByRole("button")
    .filter((button) =>
      [
        "Connect wallet to claim",
        "Claim name",
        "Claim in progress...",
        "Complete name setup",
      ].includes(button.textContent ?? ""),
    );

describe("the plan before a wallet is connected", () => {
  it("shows one step and one approval for a free name on a controller network", async () => {
    await mount(controllerConfig, false);
    await search();
    expect(stepHeadings()).toEqual(["Step 1 of 1"]);
    expect(summary()).toBe("Claim alice.qrl: 1 wallet approval. Connect your wallet to start.");
    expect(screen.getByText("Wallet approvals").nextElementSibling?.textContent).toBe(
      "1 remaining",
    );
  });

  it("keeps the step list of a network without a controller", async () => {
    await mount(plainConfig, false);
    await search();
    expect(stepHeadings()).toEqual(["Step 1 of 4", "Step 2 of 4", "Step 3 of 4", "Step 4 of 4"]);
    expect(summary()).toBe("Connect your wallet to see the approvals alice.qrl needs.");
    expect(screen.queryByText("Wallet approvals")).toBeNull();
  });

  it("counts the primary name step when the controller cannot set it", async () => {
    const chain = new MockChain();
    chain.primaryGrant = false;
    await mount(controllerConfig, false, chain);
    await search();
    expect(summary()).toBe("Claim alice.qrl: 1 wallet approval. Connect your wallet to start.");
    fireEvent.click(screen.getByLabelText("Use as my primary name"));
    expect(stepHeadings()).toEqual(["Step 1 of 2", "Step 2 of 2"]);
    expect(summary()).toBe("Claim alice.qrl: 2 wallet approvals. Connect your wallet to start.");
  });

  it("shows the same steps and count after the wallet connects", async () => {
    const { connect } = await mount(controllerConfig, false);
    await search();
    const before = {
      steps: stepHeadings(),
      count: screen.getByText("Wallet approvals").nextElementSibling?.textContent,
    };
    await connect();
    await screen.findByText("Set up alice.qrl: 1 wallet approval remaining.");
    expect(stepHeadings()).toEqual(before.steps);
    expect(screen.getByText("Wallet approvals").nextElementSibling?.textContent).toBe(before.count);
  });

  it("does not offer the plan for a name that is registered", async () => {
    const chain = new MockChain();
    chain.seed("alice", ACCOUNT);
    await mount(controllerConfig, false, chain);
    await search();
    expect(screen.queryByText("Wallet approvals")).toBeNull();
    expect(screen.queryByText(/Connect your wallet to start/)).toBeNull();
  });

  it("reads the controller setting once for two searches", async () => {
    const chain = new MockChain();
    const reads = vi.fn();
    const request = chain.request.bind(chain);
    vi.spyOn(chain, "request").mockImplementation((args) => {
      const call = Array.isArray(args.params) ? args.params[0] : undefined;
      if (
        args.method === "qrl_call" &&
        typeof call === "object" &&
        call !== null &&
        "data" in call &&
        typeof call.data === "string" &&
        call.data === selector("primaryEnabled()") &&
        "to" in call &&
        typeof call.to === "string" &&
        call.to.toLowerCase() === CONTROLLER.toLowerCase()
      )
        reads();
      return request(args);
    });
    await mount(controllerConfig, false, chain);
    await search("alice");
    await search("bobby");
    expect(summary()).toBe("Claim bobby.qrl: 1 wallet approval. Connect your wallet to start.");
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe("the action block", () => {
  it("is one block with the tick box and the button, between the field and the details", async () => {
    await mount(controllerConfig, false);
    await search();
    const blocks = document.querySelectorAll(".claim-action");
    expect(blocks).toHaveLength(1);
    const block = must(blocks[0]);
    expect(block.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(actionButtons()).toHaveLength(1);
    expect(block.contains(actionButtons()[0] ?? null)).toBe(true);
    expect(block.textContent).toContain("alice.qrl is available.");
    expect(block.textContent).toContain("1 wallet approval remaining.");
    const field = must(document.getElementById("name"));
    const details = must(document.querySelector(".search-result"));
    expect(field.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is described by the summary line", async () => {
    await mount(controllerConfig, false);
    await search();
    const button = actionButtons()[0];
    const id = button?.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    expect(document.getElementById(id ?? "")?.textContent).toBe(summary());
  });

  it("comes before the details in the document on a dedicated page, whatever the width", async () => {
    await mount(controllerConfig, false, new MockChain(), true);
    await search();
    const block = must(document.querySelector(".claim-action"));
    const details = must(document.querySelector(".search-result"));
    expect(block.closest("#register-panel")).not.toBeNull();
    expect(block.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The tab order: the field, Search, the tick box, the button.
    const order = [
      document.getElementById("name"),
      screen.getByRole("button", { name: "Search" }),
      screen.getByLabelText("Use as my primary name"),
      ...actionButtons(),
    ];
    for (let i = 1; i < order.length; i++)
      expect(
        must(order[i - 1]).compareDocumentPosition(must(order[i])) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    expect(document.querySelectorAll(".claim-action")).toHaveLength(1);
    expect(actionButtons()).toHaveLength(1);
  });

  it("keeps the Register link target on a part that has a box", async () => {
    await mount(controllerConfig, false, new MockChain(), true);
    const target = must(document.getElementById("register"));
    expect(target.classList.contains("register-top")).toBe(true);
    expect(document.querySelector('a[href="#register"]')).not.toBeNull();
    expect(target.querySelector("#name")).not.toBeNull();
  });

  it("stays after the search field on a narrow dedicated page", async () => {
    await mount(controllerConfig, false, new MockChain(), true);
    await search();
    const block = must(document.querySelector(".claim-action"));
    expect(block.closest("#register-panel")).not.toBeNull();
    expect(actionButtons()).toHaveLength(1);
  });
});

describe("the button label and state", () => {
  it("offers to connect a wallet when none is connected", async () => {
    await mount(controllerConfig, false);
    await search();
    const [button] = actionButtons();
    expect(button?.textContent).toBe("Connect wallet to claim");
    expect(button?.hasAttribute("disabled")).toBe(false);
  });

  it("offers the claim when a wallet is connected and ready", async () => {
    await mount(controllerConfig, true);
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    expect(actionButtons().map((b) => b.textContent)).toEqual(["Claim name"]);
  });

  it("says the claim is in progress and disables the button", async () => {
    const chain = new MockChain();
    const request = chain.request.bind(chain);
    vi.spyOn(chain, "request").mockImplementation((args) =>
      args.method === "qrl_sendTransaction" ? new Promise(() => undefined) : request(args),
    );
    await mount(controllerConfig, true, chain);
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByRole("button", { name: "Claim in progress..." });
    expect(actionButtons().map((b) => b.textContent)).toEqual(["Claim in progress..."]);
    expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(true);
    expect(
      document.querySelector<HTMLInputElement>('.claim-action input[type="checkbox"]')?.disabled,
    ).toBe(true);
  });

  it("offers to complete the setup of a name the account owns", async () => {
    const chain = new MockChain();
    chain.seed("alice", ACCOUNT);
    await mount(controllerConfig, true, chain);
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    expect(actionButtons().map((b) => b.textContent)).toEqual(["Complete name setup"]);
    expect(document.querySelector(".claim-action")?.textContent).toContain(
      "alice.qrl is registered to you.",
    );
  });

  it("disables the button while a pending claim is recorded", async () => {
    savePendingClaim(controllerConfig, {
      name: "carol.qrl",
      account: ACCOUNT,
      primary: false,
      update: { step: "claim", status: "approval" },
    });
    await mount(controllerConfig, true);
    await search();
    await waitFor(() => {
      expect(actionButtons()).toHaveLength(1);
    });
    expect(actionButtons()[0]?.textContent).toBe("Claim name");
    expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(true);
  });
});

describe("states that offer nothing to claim", () => {
  it("shows no approvals count for a finished name", async () => {
    await mount(controllerConfig, true);
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByText("alice.qrl is ready. It resolves to your address.");
    expect(document.querySelector(".claim-action")?.textContent).not.toMatch(
      /approvals? remaining/,
    );
  });

  it("shows the sentence and no button for a name of another account", async () => {
    const chain = new MockChain();
    chain.seed("alice", OTHER);
    await mount(controllerConfig, true, chain);
    await search();
    expect(document.querySelector(".claim-action")?.textContent).toContain(
      "alice.qrl is already registered.",
    );
    expect(actionButtons()).toHaveLength(0);
  });

  it("shows no button for a registered name without a wallet", async () => {
    const chain = new MockChain();
    chain.seed("alice", OTHER);
    await mount(controllerConfig, false, chain);
    await search();
    expect(actionButtons()).toHaveLength(0);
  });

  it("reads the controller setting again after an answer that is not a boolean", async () => {
    const chain = new MockChain();
    const reads = vi.fn();
    const request = chain.request.bind(chain);
    vi.spyOn(chain, "request").mockImplementation((args) => {
      const call = Array.isArray(args.params) ? args.params[0] : undefined;
      if (
        args.method === "qrl_call" &&
        typeof call === "object" &&
        call !== null &&
        "data" in call &&
        call.data === selector("primaryEnabled()") &&
        "to" in call &&
        typeof call.to === "string" &&
        call.to.toLowerCase() === CONTROLLER.toLowerCase()
      ) {
        reads();
        if (reads.mock.calls.length === 1) return Promise.resolve("0x");
      }
      return request(args);
    });
    await mount(controllerConfig, false, chain);
    await search("alice");
    expect(stepHeadings()).toHaveLength(4);
    await search("bobby");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(stepHeadings()).toEqual(["Step 1 of 1"]);
  });
});

describe("wording and states", () => {
  it("says one wallet approval in the singular for a step-by-step plan", async () => {
    const chain = new MockChain();
    const parsed = registrationName("alice");
    chain.seed("alice", ACCOUNT);
    chain.resolvers.set(parsed.node, plainConfig.contracts.QRLPublicResolver ?? "");
    chain.addresses.set(parsed.node, ACCOUNT);
    await mount(plainConfig, true, chain);
    await search();
    await screen.findByText("Set up alice.qrl: 1 wallet approval remaining.");
    expect(document.querySelector(".claim-action")?.textContent).toContain(
      "1 wallet approval remaining.",
    );
  });

  it("says a registered name is registered when no wallet is connected", async () => {
    const chain = new MockChain();
    chain.seed("alice", OTHER);
    await mount(controllerConfig, false, chain);
    await search();
    expect(summary()).toBe("alice.qrl is registered. Connect your wallet if it is yours.");
  });

  it("offers no claim to the new account when the name went to the old one during a claim", async () => {
    const wallet = new TestWallet();
    const send = wallet.request.bind(wallet);
    vi.spyOn(wallet, "request").mockImplementation((args) =>
      args.method === "qrl_sendTransaction" ? new Promise(() => undefined) : send(args),
    );
    const controller = new WalletController(controllerConfig);
    render(<App config={controllerConfig} provider={wallet} controller={controller} />);
    await act(() =>
      controller.connectExtension({
        id: "com.qrlwallet.extension",
        name: "MyQRLWallet Extension",
        provider: wallet,
      }),
    );
    await screen.findByText("Ready");
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByRole("button", { name: "Claim in progress..." });
    wallet.seed("alice", ACCOUNT);
    await act(async () => {
      wallet.accounts = [OTHER];
      wallet.emit("accountsChanged", [OTHER]);
      await Promise.resolve();
    });
    await screen.findByText("Registered", { selector: "dd" });
    // The page ends the claim of the old account when the account changes.
    expect(actionButtons()).toHaveLength(0);
    expect(document.querySelector(".claim-action")?.textContent).toContain(
      "alice.qrl is already registered.",
    );
  });

  it("keeps the disabled button while a claim runs and the name went to another account", async () => {
    const chain = new MockChain();
    const request = chain.request.bind(chain);
    vi.spyOn(chain, "request").mockImplementation((args) =>
      args.method === "qrl_sendTransaction" ? new Promise(() => undefined) : request(args),
    );
    await mount(controllerConfig, true, chain);
    await search();
    await waitFor(() => {
      expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Claim name" }));
    await screen.findByRole("button", { name: "Claim in progress..." });
    chain.seed("alice", OTHER);
    fireEvent.click(screen.getByRole("button", { name: "Refresh names" }));
    await screen.findByText("Registered", { selector: "dd" });
    expect(actionButtons().map((b) => b.textContent)).toEqual(["Claim in progress..."]);
    expect(actionButtons()[0]?.hasAttribute("disabled")).toBe(true);
  });
});
