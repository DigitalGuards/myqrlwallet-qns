/**
 * Site identity. Everything that names a host, an organisation or a product
 * lives here, so one code base builds more than one site. The identity is plain
 * data: vite.config.ts resolves it once and injects the result as one constant,
 * so a build carries only its own site. The app imports the types of this file
 * and nothing else from it; only the build and the tests import the code.
 */
export const SITE_IDS = ["names", "dotqrl"] as const;
export type SiteId = (typeof SITE_IDS)[number];

export interface SiteLink {
  label: string;
  href: string;
}

export interface SiteIcon {
  rel: string;
  href: string;
  type?: string;
  sizes?: string;
}

export interface SiteIdentity {
  id: SiteId;
  /** True for the dedicated app layout (header, home, About, footer of its own). */
  dedicated: boolean;
  canonicalUrl: string;
  title: string;
  description: string;
  themeColors: { light: string; dark: string | null };
  share: {
    siteName: string;
    title: string;
    description: string;
    image: string;
    twitterSite: string | null;
  };
  icons: SiteIcon[];
  manifest: string | null;
  brand: { href: string; label: string; mark: string | null; name: string; suffix: string };
  /** Network label by config network name; unknown names show as they are. */
  networkLabels: Record<string, string>;
  operator: string | null;
  /** Explorer transaction page up to the hash; the hash is appended. */
  explorerTxBase: string;
  partnerLine: string;
  /** The sentence about mainnet rules in the About section. */
  mainnetLine: string;
  /** An optional quiet line under the hero sentence. */
  heroLine: string | null;
  /** The Registration row of a name search result. */
  registrationRow: { label: string; value: string };
  links: { source: string; sourceLabel: string; footer: SiteLink[]; about: SiteLink[] };
}

/** The one place that names the dedicated site's host. */
const HOST = "dotqrl.com";

const SOURCE = "https://github.com/DigitalGuards/myqrlwallet-qns";

const PARTNER_LINE =
  "QNS is built for the QRL ecosystem by DigitalGuards, the team behind MyQRLWallet.";
const MAINNET_LINE = "Mainnet rules will be published before launch.";

function partnerLinks(extra: SiteLink | null): SiteLink[] {
  return [
    { label: "DigitalGuards", href: "https://digitalguards.nl" },
    { label: "MyQRLWallet", href: "https://myqrlwallet.com" },
    ...(extra ? [extra] : []),
  ];
}

/** The QRL project's own site, linked from the footer of the dedicated site. */
const QRL_SITE: SiteLink = { label: "theqrl.org", href: "https://www.theqrl.org/" };

/**
 * The site a link belongs to: its host name without a leading "www." and without a
 * trailing dot. The port is ignored, and a subdomain such as docs.theqrl.org is a
 * site of its own.
 */
function siteOf(href: string): string | null {
  try {
    return new URL(href).hostname.replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** One link per site: the fixed theqrl.org link is left out when the extra link points to theqrl.org. */
function projectLinks(extra: SiteLink | null): SiteLink[] {
  return extra && siteOf(extra.href) === siteOf(QRL_SITE.href) ? [] : [QRL_SITE];
}

const REMOTE_ICONS: SiteIcon[] = [
  {
    rel: "icon",
    type: "image/png",
    href: "https://myqrlwallet.com/img/favicon-96x96.png",
    sizes: "96x96",
  },
  { rel: "icon", type: "image/svg+xml", href: "https://myqrlwallet.com/img/favicon.svg" },
  { rel: "shortcut icon", href: "https://myqrlwallet.com/img/favicon.ico" },
  {
    rel: "apple-touch-icon",
    sizes: "180x180",
    href: "https://myqrlwallet.com/img/apple-touch-icon.png",
  },
];

/** Optional text and link of the dedicated site. Every value is plain text. */
export interface SiteOverrides {
  partnerLine?: string;
  mainnetLine?: string;
  heroLine?: string;
  partnerLink?: SiteLink;
}

export function resolveSite(id: SiteId, overrides: SiteOverrides = {}): SiteIdentity {
  if (id === "names") {
    return {
      id,
      dedicated: false,
      canonicalUrl: "https://myqrlwallet.com/names/",
      title: "QRL Name Service (QNS): claim your .qrl name | MyQRLWallet",
      description:
        "Give your QRL 2.0 address a readable .qrl name. Search a name, register it from your wallet, and use it in MyQRLWallet and on the block explorer.",
      themeColors: { light: "#e6f5fd", dark: null },
      share: {
        siteName: "MyQRLWallet",
        title: "QRL Name Service: your name on QRL",
        description: "Find and claim your .qrl name on QRL 2.0.",
        image: "https://myqrlwallet.com/img/og-image.png",
        twitterSite: "@myqrlwallet",
      },
      icons: REMOTE_ICONS,
      manifest: "https://myqrlwallet.com/img/site.webmanifest",
      brand: {
        href: "https://myqrlwallet.com/",
        label: "MyQRLWallet home",
        mark: "https://myqrlwallet.com/img/mark.svg",
        name: "MyQRLWallet",
        suffix: "Names",
      },
      networkLabels: { rc1: "MyQRLWallet RC1 Testnet", "testnet-512": "MyQRLWallet Testnet v3" },
      operator: null,
      explorerTxBase: "https://shorscan.com/tx/",
      partnerLine: PARTNER_LINE,
      mainnetLine: MAINNET_LINE,
      heroLine: null,
      registrationRow: { label: "Registration price", value: "Free" },
      links: {
        source: SOURCE,
        sourceLabel: "Source code",
        footer: [{ label: "MyQRLWallet", href: "https://qrlwallet.com" }],
        about: [],
      },
    };
  }
  return {
    id,
    dedicated: true,
    canonicalUrl: `https://${HOST}/`,
    title: "QNS, the QRL Name Service: your .qrl name",
    description:
      "Give your QRL 2.0 address a readable .qrl name. Search a name and register it from your wallet. QNS runs on a QRL 2.0 test network.",
    themeColors: {
      light: "#f6f8fa",
      dark: "#0a1720",
    },
    share: {
      siteName: "QNS",
      title: "QNS, the QRL Name Service",
      description: "Find and claim your .qrl name on a QRL 2.0 test network.",
      image: `https://${HOST}/og-image.png`,
      twitterSite: null,
    },
    icons: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "icon", type: "image/png", href: "/favicon-96x96.png", sizes: "96x96" },
      { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon.png" },
    ],
    manifest: "/site.webmanifest",
    brand: { href: "/", label: "QNS home", mark: null, name: "QNS", suffix: "QRL Name Service" },
    networkLabels: { rc1: "RC1 Testnet", "testnet-512": "Testnet v3" },
    operator: "Operated by DigitalGuards",
    explorerTxBase: "https://shorscan.com/tx/",
    partnerLine: overrides.partnerLine ?? PARTNER_LINE,
    mainnetLine: overrides.mainnetLine ?? MAINNET_LINE,
    heroLine: overrides.heroLine ?? null,
    registrationRow: { label: "Registration", value: "Free on the test network" },
    links: {
      source: SOURCE,
      sourceLabel: "Source code",
      footer: [
        ...partnerLinks(overrides.partnerLink ?? null),
        ...projectLinks(overrides.partnerLink ?? null),
        { label: "ShorScan", href: "https://shorscan.com" },
      ],
      about: [
        ...partnerLinks(overrides.partnerLink ?? null),
        { label: "ShorScan explorer", href: "https://shorscan.com" },
      ],
    },
  };
}

function pick<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined || value === "") return fallback;
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw new Error(`Unknown ${name} value "${value}"`);
  return match;
}

const LONGEST_LINE = 240;
const LONGEST_LABEL = 40;
const LONGEST_URL = 200;
/** Control and format characters (bidi overrides, isolates, zero-width) and line separators. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** A one-line plain text value. Empty means absent. */
function text(name: string, value: string | undefined, longest: number): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return undefined;
  if (trimmed.length > longest)
    throw new Error(`${name} is longer than ${String(longest)} characters`);
  if (INVISIBLE.test(trimmed)) throw new Error(`${name} must be plain text on one line`);
  return trimmed;
}

/** "Label|https://host/": plain label and an https URL without credentials. */
function link(name: string, value: string | undefined): SiteLink | undefined {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return undefined;
  const cut = trimmed.indexOf("|");
  if (cut < 1) throw new Error(`${name} must look like Label|https://host/`);
  const label = text(`${name} label`, trimmed.slice(0, cut), LONGEST_LABEL);
  if (label === undefined || /[<>]/.test(label))
    throw new Error(`${name} label must be plain text`);
  const target = text(`${name} URL`, trimmed.slice(cut + 1), LONGEST_URL);
  if (target === undefined) throw new Error(`${name} must end in an https URL`);
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new Error(`${name} must end in an https URL`);
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hostname === ""
  )
    throw new Error(`${name} must end in an https URL without credentials`);
  return { label, href: url.href };
}

export function siteFromEnv(env: {
  VITE_SITE?: string | undefined;
  VITE_PARTNER_LINE?: string | undefined;
  VITE_MAINNET_LINE?: string | undefined;
  VITE_HERO_LINE?: string | undefined;
  VITE_PARTNER_LINK?: string | undefined;
}): SiteIdentity {
  const id = pick("VITE_SITE", env.VITE_SITE, SITE_IDS, "names");
  const overrides: SiteOverrides = {};
  const partnerLine = text("VITE_PARTNER_LINE", env.VITE_PARTNER_LINE, LONGEST_LINE);
  const mainnetLine = text("VITE_MAINNET_LINE", env.VITE_MAINNET_LINE, LONGEST_LINE);
  const heroLine = text("VITE_HERO_LINE", env.VITE_HERO_LINE, LONGEST_LINE);
  const partnerLink = link("VITE_PARTNER_LINK", env.VITE_PARTNER_LINK);
  if (partnerLine !== undefined) overrides.partnerLine = partnerLine;
  if (mainnetLine !== undefined) overrides.mainnetLine = mainnetLine;
  if (heroLine !== undefined) overrides.heroLine = heroLine;
  if (partnerLink !== undefined) overrides.partnerLink = partnerLink;
  return resolveSite(id, overrides);
}
