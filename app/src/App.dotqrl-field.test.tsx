import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registrationTransaction } from "@qns/sdk";
import { stringArgument } from "../../sdk/src/abi";
import { ACCOUNT, config, MockChain } from "../../sdk/src/__tests__/mockProvider";
import { registrationName } from "../../sdk/src/registration";
import { App } from "./App";
import { TestWallet } from "./__tests__/mockWallet";
import { resolveSite } from "./site";
import { savePendingClaim } from "./storage";
import { WalletController } from "./wallet";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(cleanup);

const testnet = { ...config, network: "testnet-v3-private" };
const site = resolveSite("dotqrl");

function extensionOf(chain: TestWallet) {
  return {
    id: "com.qrlwallet.extension",
    name: "MyQRLWallet Extension",
    provider: {
      request: (args: Parameters<TestWallet["request"]>[0]) => chain.request(args),
      listen: () => () => {
        // This request-only provider installs no event listeners to remove.
      },
    },
  };
}

async function open(chain: TestWallet) {
  const controller = new WalletController(testnet);
  render(<App config={testnet} provider={chain} controller={controller} site={site} />);
  await act(() => controller.connectExtension(extensionOf(chain)));
  await screen.findByText("Ready");
  return controller;
}

function field(): HTMLInputElement {
  const element = screen.getByRole("textbox", { name: "Name" });
  if (!(element instanceof HTMLInputElement)) throw new Error("Expected an input");
  return element;
}

async function pendingClaim(chain: TestWallet) {
  const hash = await chain.request({
    method: "qrl_sendTransaction",
    params: [registrationTransaction("alice", ACCOUNT, "register", testnet)],
  });
  if (typeof hash !== "string") throw new Error("Invalid mock hash");
  savePendingClaim(testnet, {
    name: "alice.qrl",
    account: ACCOUNT,
    update: { step: "register", status: "unconfirmed", hash },
  });
}

it("holds the label alone when Continue puts a name from My names into the field", async () => {
  const chain = new TestWallet();
  chain.seed("alice", ACCOUNT);
  const node = registrationName("alice").node;
  chain.resolverLog("NameChanged(bytes32,string)", node, `0x${stringArgument("alice.qrl")}`);
  await open(chain);
  fireEvent.click(await screen.findByRole("button", { name: "Finish name setup" }));
  await waitFor(() => {
    expect(field().value).toBe("alice");
  });
});

it("holds the label alone when a pending claim is recovered", async () => {
  const chain = new TestWallet();
  await pendingClaim(chain);
  await open(chain);
  fireEvent.click(await screen.findByRole("button", { name: "Check confirmation" }));
  await waitFor(() => {
    expect(field().value).toBe("alice");
  });
});

it("holds the label alone when a pending claim is discarded", async () => {
  const chain = new TestWallet();
  await pendingClaim(chain);
  await open(chain);
  fireEvent.click(await screen.findByRole("button", { name: "Discard pending state" }));
  await waitFor(() => {
    expect(field().value).toBe("alice");
  });
  expect(field().value).not.toContain(".qrl");
});

it("trims and strips the suffix in one place, so the figure shows what the search looks up", async () => {
  const chain = new MockChain();
  const { container } = render(
    <App
      config={testnet}
      provider={chain}
      controller={new WalletController(testnet)}
      site={site}
    />,
  );
  for (const typed of ["mara ", " mara", "mara.qrl ", "mara.QRL "]) {
    fireEvent.change(field(), { target: { value: typed } });
    expect(field().value, typed).toBe("mara");
    expect(container.querySelector(".motif-name")?.textContent, typed).toBe("mara.qrl");
  }
  fireEvent.change(field(), { target: { value: "Mara" } });
  expect(field().value).toBe("Mara");
  expect(container.querySelector(".motif-name")?.textContent).toBe("mara.qrl");
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Search" })).toHaveProperty("disabled", false);
  });
  fireEvent.change(field(), { target: { value: "mara.qrl " } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  const result = within(screen.getByRole("region", { name: "Find your .qrl name" }));
  expect(await result.findByText("mara.qrl", { selector: "dd" })).toBeDefined();
  expect(screen.queryByText(/unsupported character/)).toBeNull();
});

it("shows a wallet failure above the search field and keeps About to the network rows", async () => {
  const chain = new TestWallet();
  const controller = new WalletController(testnet);
  render(<App config={testnet} provider={chain} controller={controller} site={site} />);
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: {
        request: () => Promise.reject(new Error("Wallet refused the connection")),
        listen: () => () => {
          // This request-only provider installs no event listeners to remove.
        },
      },
    }),
  );
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Wallet refused the connection");
  const about = screen.getByRole("region", { name: "About QNS" });
  expect(about.contains(alert)).toBe(false);
  expect(alert.compareDocumentPosition(field()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    within(about).queryByRole("button", { name: /Connect again|Reconnect wallet/ }),
  ).toBeNull();
});

it("keeps the status line mounted and quiet before a search, and shows it after", async () => {
  const chain = new MockChain();
  render(
    <App
      config={testnet}
      provider={chain}
      controller={new WalletController(testnet)}
      site={site}
    />,
  );
  const status = document.querySelector(".claim-summary");
  expect(status?.getAttribute("role")).toBe("status");
  expect(status?.classList.contains("quiet")).toBe(true);
  fireEvent.change(field(), { target: { value: "alice" } });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Search" })).toHaveProperty("disabled", false);
  });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Availability");
  expect(document.querySelector(".claim-summary.quiet")).toBeNull();
  expect(document.querySelector(".claim-summary")).not.toBeNull();
});
