// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Builds the app for a site and returns the text of every page asset. What it checks: a build
 * carries only its own site's identity data (hosts, titles, labels, links), because the identity
 * is injected as one constant. It does not check the components: the layouts of both sites are in
 * both bundles until the old page is retired (see "Site builds" in the README).
 */
const appDir = resolve(import.meta.dirname, "..");
const outputs: string[] = [];
afterAll(() => {
  for (const dir of outputs) rmSync(dir, { recursive: true, force: true });
});

async function bundleOf(env: Record<string, string>): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "qns-bundle-"));
  outputs.push(outDir);
  const previous = { ...process.env };
  Object.assign(process.env, env);
  try {
    await build({
      root: appDir,
      configFile: resolve(appDir, "vite.config.ts"),
      logLevel: "silent",
      build: { outDir, emptyOutDir: true, write: true },
    });
  } finally {
    for (const key of Object.keys(env)) {
      const old = previous[key];
      if (old === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = old;
    }
  }
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(join(dir, entry.name))
        : /\.(js|css|html|json|webmanifest|svg)$/.test(entry.name)
          ? [join(dir, entry.name)]
          : [],
    );
  return files(outDir)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

const SLOW = 120_000;

describe("a build carries only its own site's identity data", () => {
  it(
    "keeps the names identity out of a dotqrl build",
    async () => {
      const text = await bundleOf({ VITE_SITE: "dotqrl" });
      for (const own of [
        "https://dotqrl.com/",
        "Operated by DigitalGuards",
        "Free on the test network",
        "https://www.theqrl.org/",
      ])
        expect(text, own).toContain(own);
      for (const other of [
        "myqrlwallet.com/img",
        "| MyQRLWallet",
        "zondscan.com",
        "https://myqrlwallet.com/names/",
        "MyQRLWallet Testnet v3",
        "Registration price",
      ])
        expect(text, other).not.toContain(other);
    },
    SLOW,
  );

  it(
    "keeps the dotqrl identity out of a names build",
    async () => {
      const text = await bundleOf({ VITE_SITE: "names" });
      for (const own of [
        "https://myqrlwallet.com/names/",
        "MyQRLWallet Testnet v3",
        "Registration price",
        "zondscan.com/tx/",
      ])
        expect(text, own).toContain(own);
      for (const other of [
        "dotqrl.com",
        "Operated by DigitalGuards",
        "Free on the test network",
        "shorscan.com/tx/",
        "https://www.theqrl.org/",
      ])
        expect(text, other).not.toContain(other);
    },
    SLOW,
  );

  it(
    "carries the optional texts of a dotqrl build and nothing else",
    async () => {
      const text = await bundleOf({
        VITE_SITE: "dotqrl",
        VITE_PARTNER_LINE: "QNS is built with Example Org.",
        VITE_PARTNER_LINK: "Example Org|https://example.org/",
      });
      expect(text).toContain("QNS is built with Example Org.");
      expect(text).toContain("https://example.org/");
      expect(text).not.toContain("zondscan.com");
    },
    SLOW,
  );
});
