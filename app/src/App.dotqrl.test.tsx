import { act, cleanup, fireEvent, waitFor, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { config, MockChain } from "../../sdk/src/__tests__/mockProvider";
import { App } from "./App";
import { resolveSite } from "./site";
import { TestWallet } from "./__tests__/mockWallet";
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

const example = resolveSite("dotqrl", {
  partnerLine: "QNS is built with Example Org.",
  mainnetLine: "Example mainnet sentence.",
  heroLine: "A project with Example Org <b>",
  partnerLink: { label: "Example Org", href: "https://example.org/" },
});

function renderSite(site = resolveSite("dotqrl")) {
  const chain = new MockChain();
  return render(
    <App
      config={testnet}
      provider={chain}
      controller={new WalletController(testnet)}
      site={site}
    />,
  );
}

it("shows the dedicated header, network label, About and footer with neutral texts", () => {
  renderSite();
  expect(screen.getByRole("link", { name: "QNS home" }).textContent).toBe("QNSQRL Name Service");
  const nav = within(screen.getByRole("navigation", { name: "Main navigation" }));
  expect(nav.getAllByRole("link").map((link) => link.textContent)).toEqual([
    "Register",
    "My names",
    "Look up",
    "About",
  ]);
  expect(screen.getByText("QRL 2.0 test network")).toBeDefined();
  expect(screen.getByText("Operated by DigitalGuards")).toBeDefined();
  expect(screen.queryByText(/MyQRLWallet Testnet/)).toBeNull();
  const about = within(screen.getByRole("region", { name: "About QNS" }));
  expect(about.getByText(/Mainnet rules will be published before launch\./)).toBeDefined();
  const footer = within(screen.getByRole("contentinfo"));
  expect(footer.getByText("QNS")).toBeDefined();
  expect(
    footer.getByText(
      "QNS is built for the QRL ecosystem by DigitalGuards, the team behind MyQRLWallet.",
    ),
  ).toBeDefined();
  expect(footer.getAllByRole("link").map((link) => link.textContent)).toEqual([
    "DigitalGuards",
    "MyQRLWallet",
    "theqrl.org",
    "ShorScan",
    "Source code",
  ]);
  expect(footer.getByRole("link", { name: "theqrl.org" }).getAttribute("href")).toBe(
    "https://www.theqrl.org/",
  );
  expect(footer.getByText(/Test network\./)).toBeDefined();
  expect(document.querySelector(".hero-line")).toBeNull();
});

it("marks the header button while an extension account is connected", async () => {
  const chain = new MockChain();
  const controller = new WalletController(testnet);
  render(
    <App config={testnet} provider={chain} controller={controller} site={resolveSite("dotqrl")} />,
  );
  const header = within(screen.getByRole("banner"));
  expect(header.getByRole("button", { name: "Connect wallet" }).className).toBe("secondary");
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: {
        request: (args) => chain.request(args),
        listen: () => () => {
          // This request-only provider installs no event listeners to remove.
        },
      },
    }),
  );
  await waitFor(() => {
    expect(header.getByRole("button", { name: "Disconnect" }).className).toBe(
      "secondary connected",
    );
  });
  await act(() => controller.disconnect());
  await waitFor(() => {
    expect(header.getByRole("button", { name: "Connect wallet" }).className).toBe("secondary");
  });
});

it("keeps the outline while an extension is chosen and has shared no account yet", async () => {
  const chain = new MockChain();
  const controller = new WalletController(testnet);
  render(
    <App config={testnet} provider={chain} controller={controller} site={resolveSite("dotqrl")} />,
  );
  const header = within(screen.getByRole("banner"));
  act(() => {
    void controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: {
        // The extension never answers: its owner has not unlocked or approved yet.
        request: () => new Promise<unknown>(() => undefined),
        listen: () => () => {
          // This request-only provider installs no event listeners to remove.
        },
      },
    });
  });
  await waitFor(() => {
    expect(header.getByRole("button", { name: "Disconnect" }).className).toBe("secondary");
  });
});

it("marks the header button for a paired wallet that shared its account", async () => {
  localStorage.setItem(
    `qns:wallet:${testnet.chainId}:${testnet.contracts.QNSRegistry ?? ""}`,
    "relay",
  );
  const relay = new TestWallet();
  relay.stored = true;
  relay.connected = true;
  const controller = new WalletController(testnet, () => relay);
  render(
    <App
      config={testnet}
      provider={new MockChain()}
      controller={controller}
      site={resolveSite("dotqrl")}
    />,
  );
  const header = within(screen.getByRole("banner"));
  await waitFor(() => {
    expect(header.getByRole("button", { name: "Disconnect" }).className).toBe(
      "secondary connected",
    );
  });
});

it("renders the optional texts and the extra link as plain text", () => {
  renderSite(example);
  expect(screen.getByText("A project with Example Org <b>")).toBeDefined();
  expect(document.querySelector(".hero-line b")).toBeNull();
  expect(screen.getByText(/Example mainnet sentence\./)).toBeDefined();
  const footer = within(screen.getByRole("contentinfo"));
  expect(footer.getByText("QNS is built with Example Org.")).toBeDefined();
  expect(footer.getByRole("link", { name: "Example Org" }).getAttribute("href")).toBe(
    "https://example.org/",
  );
  const about = within(screen.getByRole("region", { name: "About QNS" }));
  expect(about.getByRole("link", { name: "Example Org" })).toBeDefined();
});

it("asks for a wallet in the dedicated site's own words", async () => {
  renderSite();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: vi.fn(),
  });
  const connect = screen.getAllByRole("button", { name: "Connect wallet" })[0];
  if (!connect) throw new Error("Missing connect button");
  fireEvent.click(connect);
  expect(await screen.findByText("Choose a wallet.")).toBeDefined();
  expect(screen.queryByText("Choose how to use MyQRLWallet.")).toBeNull();
});

it("keeps the field to the label next to the fixed .qrl suffix", () => {
  renderSite();
  const field = screen.getByRole("textbox", { name: "Name" });
  if (!(field instanceof HTMLInputElement)) throw new Error("Expected an input");
  expect(field.placeholder).toBe("alice");
  fireEvent.change(field, { target: { value: "alice.qrl" } });
  expect(field.value).toBe("alice");
});

it("puts the connection details in About and words the result rows", async () => {
  const chain = new MockChain();
  const controller = new WalletController(testnet);
  render(
    <App config={testnet} provider={chain} controller={controller} site={resolveSite("dotqrl")} />,
  );
  expect(screen.queryByRole("heading", { name: "Your connection" })).toBeNull();
  const about = within(screen.getByRole("region", { name: "About QNS" }));
  expect(about.getByRole("heading", { name: "Network" })).toBeDefined();
  expect(about.getByText("Chain ID")).toBeDefined();
  expect(about.getByText("QRL 2.0 test network")).toBeDefined();
  // No name has been searched yet, so the steps line stays in the page but out of sight.
  expect(screen.getByText(/Search for a name to see the steps/).classList.contains("quiet")).toBe(
    true,
  );
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: {
        request: (args) => chain.request(args),
        listen: () => () => {
          // This request-only provider installs no event listeners to remove.
        },
      },
    }),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  expect(await screen.findByText("Free on the test network")).toBeDefined();
  expect(screen.getByText("Registration")).toBeDefined();
  expect(screen.queryByText("Registration price")).toBeNull();
});

it("labels sections without numbers and lists where a name works", () => {
  renderSite();
  expect(screen.getByText("YOUR NAMES")).toBeDefined();
  expect(screen.getByText("LOOK UP")).toBeDefined();
  expect(screen.getByText("ABOUT")).toBeDefined();
  expect(screen.queryByText(/\d\d \/ /)).toBeNull();
  const where = within(screen.getByRole("region", { name: "Where your name works" }));
  expect(where.getByText("MyQRLWallet web, phone and desktop")).toBeDefined();
  expect(where.getByText("MyQRLWallet browser extension")).toBeDefined();
  expect(where.getByText("ShorScan explorer")).toBeDefined();
  expect(where.getAllByText("alice.qrl")).toHaveLength(3);
  const about = within(screen.getByRole("region", { name: "About QNS" }));
  expect(about.queryByText("Where names work")).toBeNull();
});

it("follows the typed name in the figure and the examples", () => {
  const { container } = renderSite();
  const field = screen.getByRole("textbox", { name: "Name" });
  fireEvent.change(field, { target: { value: "Mara" } });
  expect(container.querySelector(".motif-name")?.textContent).toBe("mara.qrl");
  expect(
    within(screen.getByRole("region", { name: "Where your name works" })).getAllByText("mara.qrl"),
  ).toHaveLength(3);
  fireEvent.change(field, { target: { value: "no good!" } });
  expect(container.querySelector(".motif-name")?.textContent).toBe("alice.qrl");
  expect(container.querySelector(".hero-motif")?.getAttribute("aria-hidden")).toBe("true");
});

it("shows how it works until a name has been searched", async () => {
  renderSite();
  const steps = within(screen.getByRole("region", { name: "HOW IT WORKS" }));
  expect(steps.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Search for a name.",
    "Claim it from your wallet. On the test network it is free.",
    "Use it where you would paste an address.",
  ]);
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "alice" } });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Search" })).toHaveProperty("disabled", false);
  });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Availability");
  expect(screen.queryByRole("region", { name: "HOW IT WORKS" })).toBeNull();
});
