import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { explorerTxUrl } from "./explorer";
import { resolveSite, siteFromEnv } from "./site";

const everyText = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(everyText);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(everyText);
  return [];
};

const EXAMPLE = {
  VITE_SITE: "dotqrl",
  VITE_PARTNER_LINE: "QNS is built with Example Org.",
  VITE_MAINNET_LINE: "Example mainnet sentence.",
  VITE_HERO_LINE: "A project with Example Org",
  VITE_PARTNER_LINK: "Example Org|https://example.org/",
};

describe("site identity", () => {
  it("defaults to the names site", () => {
    const site = siteFromEnv({});
    expect(site.id).toBe("names");
    expect(site.dedicated).toBe(false);
    expect(site.heroLine).toBeNull();
  });

  it("rejects an unknown site", () => {
    expect(() => siteFromEnv({ VITE_SITE: "other" })).toThrow('Unknown VITE_SITE value "other"');
  });

  it("keeps the names site as it was", () => {
    const site = resolveSite("names");
    expect(site.canonicalUrl).toBe("https://myqrlwallet.com/names/");
    expect(site.title).toBe("QRL Name Service (QNS): claim your .qrl name | MyQRLWallet");
    expect(site.brand.name).toBe("MyQRLWallet");
    expect(site.networkLabels["testnet-512"]).toBe("MyQRLWallet Testnet v3");
    expect(site.networkLabels.rc1).toBe("MyQRLWallet RC1 Testnet");
    expect(explorerTxUrl(site.explorerTxBase, "0xab")).toBe("https://shorscan.com/tx/0xab");
    expect(site.registrationRow).toEqual({ label: "Registration price", value: "Free" });
  });

  it("builds the dotqrl.com site without any other host in its page assets", () => {
    const site = resolveSite("dotqrl");
    expect(site.canonicalUrl).toBe("https://dotqrl.com/");
    expect(site.networkLabels["testnet-512"]).toBe("Testnet v3");
    expect(site.networkLabels.rc1).toBe("RC1 Testnet");
    expect(site.operator).toBe("Operated by DigitalGuards");
    expect(explorerTxUrl(site.explorerTxBase, "0xab")).toBe("https://shorscan.com/tx/0xab");
    for (const icon of site.icons) expect(icon.href.startsWith("/")).toBe(true);
    expect(site.manifest?.startsWith("/")).toBe(true);
    expect(site.brand.href).toBe("/");
    expect(site.brand.mark).toBeNull();
    expect(site.share.image.startsWith("https://dotqrl.com/")).toBe(true);
    expect(site.registrationRow).toEqual({
      label: "Registration",
      value: "Free on the test network",
    });
  });

  it("uses neutral texts and no extra link by default", () => {
    const site = resolveSite("dotqrl");
    expect(site.partnerLine).toBe(
      "QNS is built for the QRL ecosystem by DigitalGuards, the team behind MyQRLWallet.",
    );
    expect(site.mainnetLine).toBe("Mainnet rules will be published before launch.");
    expect(site.heroLine).toBeNull();
    expect(site.links.about.map((link) => link.label)).toEqual([
      "DigitalGuards",
      "MyQRLWallet",
      "ShorScan explorer",
    ]);
  });

  it("links the QRL project's own site from the footer of the dedicated site", () => {
    const labels = resolveSite("dotqrl").links.footer.map((link) => link.label);
    expect(labels).toEqual(["DigitalGuards", "MyQRLWallet", "theqrl.org", "ShorScan"]);
    expect(resolveSite("dotqrl").links.footer).toContainEqual({
      label: "theqrl.org",
      href: "https://www.theqrl.org/",
    });
    expect(resolveSite("names").links.footer.map((link) => link.label)).toEqual(["MyQRLWallet"]);
  });

  it("keeps one link per site when the extra link points to the project's own site", () => {
    for (const href of [
      "https://theqrl.org/",
      "https://www.theqrl.org/",
      "https://www.theqrl.org/about",
      "https://WWW.THEQRL.ORG/",
      "https://theqrl.org./",
      "https://theqrl.org:8443/",
    ]) {
      const site = siteFromEnv({ VITE_SITE: "dotqrl", VITE_PARTNER_LINK: `Example Org|${href}` });
      expect(site.links.footer.map((link) => link.label)).toEqual([
        "DigitalGuards",
        "MyQRLWallet",
        "Example Org",
        "ShorScan",
      ]);
      expect(site.links.footer[2]?.href).toBe(new URL(href).href);
    }
  });

  it("treats a subdomain and another domain as sites of their own", () => {
    for (const href of ["https://docs.theqrl.org/", "https://example.org/theqrl.org"]) {
      const site = siteFromEnv({ VITE_SITE: "dotqrl", VITE_PARTNER_LINK: `Example Org|${href}` });
      expect(site.links.footer.map((link) => link.label)).toEqual([
        "DigitalGuards",
        "MyQRLWallet",
        "Example Org",
        "theqrl.org",
        "ShorScan",
      ]);
    }
  });

  it("takes plain text and one link from the environment", () => {
    const site = siteFromEnv(EXAMPLE);
    expect(site.partnerLine).toBe("QNS is built with Example Org.");
    expect(site.mainnetLine).toBe("Example mainnet sentence.");
    expect(site.heroLine).toBe("A project with Example Org");
    const extra = { label: "Example Org", href: "https://example.org/" };
    expect(site.links.about).toContainEqual(extra);
    expect(site.links.footer).toContainEqual(extra);
  });

  it("treats empty overrides as absent and trims them", () => {
    const site = siteFromEnv({
      VITE_SITE: "dotqrl",
      VITE_HERO_LINE: "  ",
      VITE_PARTNER_LINE: " Hi ",
    });
    expect(site.heroLine).toBeNull();
    expect(site.partnerLine).toBe("Hi");
  });

  it("rejects long, multi-line and malformed overrides", () => {
    const dotqrl = { VITE_SITE: "dotqrl" };
    expect(() => siteFromEnv({ ...dotqrl, VITE_HERO_LINE: "x".repeat(241) })).toThrow(
      "VITE_HERO_LINE",
    );
    expect(() => siteFromEnv({ ...dotqrl, VITE_PARTNER_LINE: "a\nb" })).toThrow("plain text");
    for (const bad of [
      "no separator",
      "|https://example.org/",
      "Label|http://example.org/",
      "Label|javascript:alert(1)",
      "Label|https://user:pass@example.org/",
      "Label|not a url",
      "<b>Label</b>|https://example.org/",
      `${"x".repeat(41)}|https://example.org/`,
    ])
      expect(() => siteFromEnv({ ...dotqrl, VITE_PARTNER_LINK: bad }), bad).toThrow(
        "VITE_PARTNER_LINK",
      );
  });

  it("rejects invisible, reordering and separator characters in every override", () => {
    const dotqrl = { VITE_SITE: "dotqrl" };
    for (const bad of ["\u202e", "\u2066", "\u200b", "\u2028", "\u2029", "\u0085", "\ufeff"]) {
      for (const key of ["VITE_PARTNER_LINE", "VITE_MAINNET_LINE", "VITE_HERO_LINE"])
        expect(() => siteFromEnv({ ...dotqrl, [key]: `a${bad}b` }), `${key} ${bad}`).toThrow(key);
      expect(() =>
        siteFromEnv({ ...dotqrl, VITE_PARTNER_LINK: `La${bad}bel|https://example.org/` }),
      ).toThrow("VITE_PARTNER_LINK");
      expect(() =>
        siteFromEnv({ ...dotqrl, VITE_PARTNER_LINK: `Label|https://exa${bad}mple.org/` }),
      ).toThrow("VITE_PARTNER_LINK");
    }
  });

  it("caps the link address", () => {
    const dotqrl = { VITE_SITE: "dotqrl" };
    const path = (length: number) => `https://example.org/${"a".repeat(length - 20)}`;
    // DigitalGuards, MyQRLWallet, the extra link, theqrl.org and ShorScan.
    expect(
      siteFromEnv({ ...dotqrl, VITE_PARTNER_LINK: `Label|${path(200)}` }).links.footer,
    ).toHaveLength(5);
    expect(() => siteFromEnv({ ...dotqrl, VITE_PARTNER_LINK: `Label|${path(201)}` })).toThrow(
      "VITE_PARTNER_LINK",
    );
  });

  it("keeps the site data to plain data", () => {
    const site = resolveSite("dotqrl", {
      partnerLink: { label: "Example Org", href: "https://example.org/" },
    });
    expect(JSON.parse(JSON.stringify(site))).toEqual(site);
  });

  it("uses the wording rules in every site text", () => {
    const text = everyText(resolveSite("dotqrl")).join("\n");
    expect(text).not.toMatch(/\u2014|rather than|instead of|in place of|Zond/);
  });
});

/** Relative luminance and contrast ratio, WCAG 2. */
function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

describe("look", () => {
  const css = readFileSync(resolve(import.meta.dirname, "styles/look.css"), "utf8");
  const [light = "", dark = ""] = css.split("@media (prefers-color-scheme: dark)");
  const tokens = (block: string): Record<string, string> =>
    Object.fromEntries(
      [...block.matchAll(/--q-([a-z-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1] ?? "", m[2] ?? ""]),
    );
  const pairs: [string, string][] = [
    ["text", "bg"],
    ["muted", "bg"],
    ["link", "bg"],
    ["placeholder", "field"],
    ["text", "field"],
    ["on-accent", "accent"],
    ["eyebrow", "bg"],
    ["focus", "bg"],
    ["focus", "field"],
    ["disabled-text", "disabled-bg"],
    ["error", "error-bg"],
    ["text", "note-bg"],
    ["muted", "hover"],
    ["muted", "field"],
  ];
  /** Marks the eye needs to find: the focus ring, the current claim step, a checked box, field borders. */
  const marks: [string, string][] = [
    ["focus", "bg"],
    ["focus", "field"],
    ["focus", "hover"],
    ["line", "bg"],
    ["line", "field"],
  ];
  const check = (block: string, list: [string, string][], least: number) => {
    const merged = { ...tokens(light), ...tokens(block) };
    for (const [foreground, background] of list) {
      const fg = merged[foreground];
      const bg = merged[background];
      expect(fg, foreground).toBeDefined();
      expect(bg, background).toBeDefined();
      expect(contrast(fg ?? "", bg ?? ""), `${foreground} on ${background}`).toBeGreaterThanOrEqual(
        least,
      );
    }
  };
  it.each([
    ["light", light],
    ["dark", dark],
  ])("keeps %s text at 4.5:1 or better", (_scheme, block) => {
    check(block, pairs, 4.5);
  });
  it.each([
    ["light", light],
    ["dark", dark],
  ])("keeps %s non-text marks at 3:1 or better", (_scheme, block) => {
    check(block, marks, 3);
  });
  it("draws the current step and the checked box in the focus colour", () => {
    const structure = readFileSync(resolve(import.meta.dirname, "styles/dotqrl.css"), "utf8");
    expect(structure).toMatch(/aria-current="step"\][^}]*border-left-color: var\(--q-focus\)/);
    expect(structure).toMatch(/type="checkbox"\] \{\s*accent-color: var\(--q-focus\)/);
  });
});
