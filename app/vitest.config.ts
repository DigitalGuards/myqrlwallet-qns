import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolveSiteFromEnv } from "./src/site-env";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // Tests run as the site the environment selects (the names site by default) unless a test
  // passes another identity.
  define: { __QNS_SITE__: JSON.stringify(resolveSiteFromEnv(mode, import.meta.dirname)) },
  test: { environment: "jsdom", restoreMocks: true, maxWorkers: 2 },
}));
