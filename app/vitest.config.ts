import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolveSite } from "./src/site";

export default defineConfig({
  plugins: [react()],
  // Tests run as the default names site unless a test passes another identity.
  define: { __QNS_SITE__: JSON.stringify(resolveSite("names")) },
  test: { environment: "jsdom", restoreMocks: true, maxWorkers: 2 },
});
