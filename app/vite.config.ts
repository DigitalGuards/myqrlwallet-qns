import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { parseNetworkConfig } from "@qns/sdk";
import type { SiteIdentity } from "./src/site";
import { resolveSiteFromEnv } from "./src/site-env";

function networkConfig(): Plugin {
  const path = resolve(
    import.meta.dirname,
    "..",
    process.env.QNS_CONFIG ?? "config/testnet-512.example.json",
  );
  const read = () => {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return JSON.stringify(parseNetworkConfig(value), null, 2) + "\n";
  };
  return {
    name: "qns-network-config",
    buildStart() {
      this.addWatchFile(path);
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "qns-config.json", source: read() });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/qns-config.json") {
          next();
          return;
        }
        try {
          response.setHeader("Content-Type", "application/json");
          response.setHeader("Cache-Control", "no-store");
          response.end(read());
        } catch {
          response.statusCode = 503;
          response.end(JSON.stringify({ error: "QNS configuration is unavailable" }));
        }
      });
    },
  };
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function headTags(site: SiteIdentity): string {
  const meta = (key: "name" | "property", name: string, content: string) =>
    `<meta ${key}="${name}" content="${attribute(content)}" />`;
  const lines = [
    site.themeColors.dark === null
      ? `<meta name="theme-color" content="${site.themeColors.light}" />`
      : `<meta name="theme-color" content="${site.themeColors.light}" media="(prefers-color-scheme: light)" />\n    <meta name="theme-color" content="${site.themeColors.dark}" media="(prefers-color-scheme: dark)" />`,
    ...site.icons.map(
      (icon) =>
        `<link rel="${icon.rel}"${icon.type ? ` type="${icon.type}"` : ""}${icon.sizes ? ` sizes="${icon.sizes}"` : ""} href="${attribute(icon.href)}" />`,
    ),
    ...(site.manifest ? [`<link rel="manifest" href="${attribute(site.manifest)}" />`] : []),
    meta("name", "description", site.description),
    `<title>${attribute(site.title)}</title>`,
    `<link rel="canonical" href="${attribute(site.canonicalUrl)}" />`,
    meta("property", "og:type", "website"),
    meta("property", "og:site_name", site.share.siteName),
    meta("property", "og:url", site.canonicalUrl),
    meta("property", "og:title", site.share.title),
    meta("property", "og:description", site.share.description),
    meta("property", "og:image", site.share.image),
    meta("property", "og:image:width", "1200"),
    meta("property", "og:image:height", "630"),
    meta("name", "twitter:card", "summary_large_image"),
    ...(site.share.twitterSite ? [meta("name", "twitter:site", site.share.twitterSite)] : []),
    meta("name", "twitter:title", site.share.title),
    meta("name", "twitter:description", site.share.description),
    meta("name", "twitter:image", site.share.image),
  ];
  return lines.join("\n    ");
}

/** Writes the per-site head tags and picks the entry file that carries the site's styles. */
function siteHtml(site: SiteIdentity): Plugin {
  const entry = site.dedicated ? "entry-dotqrl.ts" : "entry-names.ts";
  return {
    name: "qns-site-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html
          .replace("<!--site-head-->", headTags(site))
          .replace("/src/main.tsx", `/src/${entry}`)
          .replace(
            '<html lang="en">',
            site.dedicated ? `<html lang="en" data-site="${site.id}">` : '<html lang="en">',
          );
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const site = resolveSiteFromEnv(mode, import.meta.dirname);
  const publicDir: string | false = site.dedicated
    ? resolve(import.meta.dirname, "public-dotqrl")
    : false;
  return {
    plugins: [react(), tailwindcss(), networkConfig(), siteHtml(site)],
    // One constant with this site's data; the other site's data never enters the bundle.
    define: { __QNS_SITE__: JSON.stringify(site) },
    // Only the dedicated site ships its own icons, manifest and share card.
    publicDir,
    // The dedicated site is served under a strict policy: no data: fonts.
    build: site.dedicated ? { assetsInlineLimit: 0 } : {},
  };
});
