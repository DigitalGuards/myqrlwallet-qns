// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { resolveSiteFromEnv } from "./site-env";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function envDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "qns-env-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

it("reads the site and the overrides from .env files", () => {
  const dir = envDir({
    ".env.production": "VITE_SITE=dotqrl\nVITE_HERO_LINE=From the file\n",
  });
  const site = resolveSiteFromEnv("production", dir, {});
  expect(site.id).toBe("dotqrl");
  expect(site.heroLine).toBe("From the file");
});

it("lets the process environment win over a file", () => {
  const dir = envDir({ ".env": "VITE_SITE=dotqrl\nVITE_HERO_LINE=From the file\n" });
  const site = resolveSiteFromEnv("production", dir, { VITE_HERO_LINE: "From the process" });
  expect(site.heroLine).toBe("From the process");
  expect(resolveSiteFromEnv("production", dir, { VITE_SITE: "names" }).id).toBe("names");
});

it("uses the names site when nothing is set, and only files of the mode", () => {
  const dir = envDir({ ".env.production": "VITE_SITE=dotqrl\n" });
  expect(resolveSiteFromEnv("production", envDir({}), {}).id).toBe("names");
  expect(resolveSiteFromEnv("test", dir, {}).id).toBe("names");
});

it("ignores variables without the VITE_ prefix in a file", () => {
  const dir = envDir({ ".env": "SITE=dotqrl\n" });
  expect(resolveSiteFromEnv("production", dir, {}).id).toBe("names");
});
