// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Builds the app for a site and returns the text of every page asset. A build must carry only
 * its own site: the other site's hosts, titles and links stay out of the bundle.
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

describe("a build carries only its own site", () => {
  it(
    "keeps the names site out of a dotqrl build",
    async () => {
      const text = await bundleOf({ VITE_SITE: "dotqrl" });
      expect(text).toContain("https://dotqrl.com/");
      for (const other of ["myqrlwallet.com/img", "| MyQRLWallet", "zondscan.com"])
        expect(text, other).not.toContain(other);
    },
    SLOW,
  );

  it(
    "keeps the dotqrl site out of a names build",
    async () => {
      const text = await bundleOf({ VITE_SITE: "names" });
      expect(text).toContain("https://myqrlwallet.com/names/");
      expect(text).not.toContain("dotqrl.com");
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
