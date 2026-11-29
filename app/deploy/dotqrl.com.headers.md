# dotqrl.com: headers and serving

Build: `VITE_SITE=dotqrl QNS_CONFIG=<config> npm run build`, with the optional `VITE_PARTNER_LINE`, `VITE_MAINNET_LINE`, `VITE_HERO_LINE` and `VITE_PARTNER_LINK` described in the README. The site is served from the root of `https://dotqrl.com/` and loads nothing from another host except the wallet relay and RPC proxy named below.

## Content-Security-Policy

The policy the site is served with. It is the agreed policy plus the two connect-ui stylesheets, allowed by hash:

```
default-src 'none'; script-src 'self'; style-src 'self' 'sha256-yneKn4QSAM3zrxsT/6J0QjUGR8QW4gqO1kuCCzMP05U=' 'sha256-O/vTYFpUegifnV15N/krOASMBrQYBiQDfEXdivIgis8='; font-src 'self'; img-src 'self' data:; connect-src 'self' https://qrlwallet.com wss://qrlwallet.com; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'
```

Why the two hashes. `@qrlwallet/connect-ui` 0.6.1 injects one inline `<style>` element into the shadow root of its approval hint (`sha256-yneKn4QSAM3zrxsT/6J0QjUGR8QW4gqO1kuCCzMP05U=`) and one into its pairing modal (`sha256-O/vTYFpUegifnV15N/krOASMBrQYBiQDfEXdivIgis8=`). Without the hashes `style-src 'self'` blocks both (`style-src-elem inline`) and the two components render unstyled. With them, a browser run of the page, a search, a connected extension wallet, the wallet picker and the pairing modal reports zero violations.

The hashes change with every `@qrlwallet/connect-ui` release. `src/connect-ui-styles.test.ts` computes the hash of what the pinned package injects and fails when this note lists different ones, so a package update cannot ship with stale hashes. Update the two hashes above and the version in this paragraph, then the test passes again.

## What connect-ui would have to change to need no hashes

Both components do this in their constructor (`dist/approval.js` in the approval hint, `dist/index.mjs` and `dist/index.js` in the pairing modal):

```js
const style = document.createElement("style");
style.textContent = hintStyles; // modalStyles in the pairing modal
shadow.append(style, ...);
```

An inline `<style>` element is governed by `style-src-elem`. A constructed stylesheet is not, so the change is:

```js
const sheet = new CSSStyleSheet();
sheet.replaceSync(hintStyles); // modalStyles in the pairing modal
shadow.adoptedStyleSheets = [sheet];
```

Keep the `<style>` element only as the fallback when `"adoptedStyleSheets" in Document.prototype` is false (Safari before 16.4), where it also keeps working under a policy that allows inline styles. Build the `CSSStyleSheet` once per module and share it between instances. A browser run confirmed the behaviour under `style-src 'self'`: the adopted sheet applies and raises no violation, and the same CSS in a `<style>` element is blocked. After that release, drop the two hashes from `style-src` and delete `src/connect-ui-styles.test.ts`.

## Other response headers

- `qns-config.json`: `Cache-Control: no-store`.
- `/assets/*`: long-lived immutable caching (file names carry a content hash).
- `index.html`: `Cache-Control: no-cache`.
- The site is one page. About is the `#about` section, so no path fallback rule is needed. Unknown paths can return the 404 page.

## Files in the build

`index.html`, `assets/`, `qns-config.json`, `favicon.svg`, `favicon-96x96.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `og-image.png` (1200x630), `site.webmanifest`. The icons and the share card are local files generated for this site (the mark ".qrl" in Archivo).
