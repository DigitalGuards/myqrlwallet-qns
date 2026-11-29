import { loadEnv } from "vite";
import { siteFromEnv, type SiteIdentity } from "./site";

/**
 * The site identity switches, read from the environment of the build or the test run: values in
 * .env files (loaded the way Vite loads them for this mode) and in the process environment, where
 * the process value wins. Vite evaluates its config before it loads .env files, so the config
 * calls this itself. Node only; the app bundle never imports it.
 */
export function resolveSiteFromEnv(
  mode: string,
  envDir: string,
  processEnv: NodeJS.ProcessEnv = process.env,
): SiteIdentity {
  return siteFromEnv({ ...loadEnv(mode, envDir, "VITE_"), ...processEnv });
}
