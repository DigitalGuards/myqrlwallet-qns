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

function injectedStyleHash(element: HTMLElement): string {
  const css = element.shadowRoot?.querySelector("style")?.textContent;
  if (!css) throw new Error("The component injects no style element");
  return `sha256-${createHash("sha256").update(css, "utf8").digest("base64")}`;
}

it("lists the hash of every stylesheet connect-ui injects", () => {
  defineQrlApprovalHint();
  defineQrlPairingModal();
  const hashes = [new QrlApprovalHint(), new QrlPairingModal()].map(injectedStyleHash);
  for (const hash of hashes) expect(note, hash).toContain(`'${hash}'`);
  const listed = [...note.matchAll(/'(sha256-[A-Za-z0-9+/=]+)'/g)].map((match) => match[1]);
  expect(new Set(listed)).toEqual(new Set(hashes));
});

it("names the connect-ui version the hashes belong to", () => {
  expect(note).toContain(`@qrlwallet/connect-ui\` ${pinned}`);
});
