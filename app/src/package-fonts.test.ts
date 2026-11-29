// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import manifest from "../package.json";

/** Entry files import fonts at build time, so a production install must have them. */
const root = resolve(import.meta.dirname, "..");

it("lists every font package an entry file imports under dependencies", () => {
  const entries = ["entry-names.ts", "entry-dotqrl.ts"];
  const imported = entries.flatMap((entry) =>
    [
      ...readFileSync(resolve(root, "src", entry), "utf8").matchAll(
        /import "(@fontsource-variable\/[a-z0-9-]+)\//g,
      ),
    ].flatMap((match) => (match[1] ? [match[1]] : [])),
  );
  expect(imported.length).toBeGreaterThanOrEqual(5);
  for (const name of imported) expect(manifest.dependencies, name).toHaveProperty(name);
});
