import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import connectUi from "@qrlwallet/connect-ui/package.json";
import { defineQrlApprovalHint, QrlApprovalHint } from "@qrlwallet/connect-ui/approval";
import { defineQrlPairingModal, QrlPairingModal } from "@qrlwallet/connect-ui";

/**
 * deploy/dotqrl.com.headers.md allows the inline stylesheets that
 * @qrlwallet/connect-ui injects into its shadow roots by hash. This test fails
 * when a connect-ui update changes what it injects, so the note is refreshed
 * before a deploy blocks the approval hint or the pairing modal.
 */
const note = readFileSync(resolve(import.meta.dirname, "../deploy/dotqrl.com.headers.md"), "utf8");
const pinned = connectUi.version;

/** The hash of every inline style element in the element's shadow root. */
function styleHashes(element: HTMLElement): string[] {
  return [...(element.shadowRoot?.querySelectorAll("style") ?? [])].map(
    (style) =>
      `sha256-${createHash("sha256")
        .update(style.textContent ?? "", "utf8")
        .digest("base64")}`,
  );
}

it("lists the hash of every stylesheet connect-ui injects", async () => {
  defineQrlApprovalHint();
  defineQrlPairingModal();
  const hint = new QrlApprovalHint();
  const modal = new QrlPairingModal();
  // Attached and opened, so styles added on connect or on open are counted too.
  document.body.append(hint, modal);
  hint.wallet = { name: "Example", icon: null, kind: "paired" };
  hint.pending = true;
  modal.setAttribute("uri", "qrlconnect://?q=fixture");
  modal.setAttribute("status", "Waiting for wallet");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const found = [...styleHashes(hint), ...styleHashes(modal)];
  expect(found.length).toBeGreaterThanOrEqual(2);
  for (const hash of found) expect(note, hash).toContain(`'${hash}'`);
  const listed = [...note.matchAll(/'(sha256-[A-Za-z0-9+/=]+)'/g)].map((match) => match[1]);
  expect(new Set(listed)).toEqual(new Set(found));
  hint.remove();
  modal.remove();
});

it("names the connect-ui version the hashes belong to", () => {
  expect(note).toContain(`@qrlwallet/connect-ui\` ${pinned}`);
});
