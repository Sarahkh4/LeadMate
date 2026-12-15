import { defineConfig, devices } from "@playwright/test";
import { TEST_TELNYX_PUBLIC_KEY } from "./tests/e2e/telnyx-test-key";

// The tests read the same .env as the app (Supabase keys, CRON_SECRET).
// SMS_MODE is forced to simulate for the app the tests start: never a real text.
try {
  process.loadEnvFile(".env");
} catch {
  /* no .env: the tests that need it will say so */
}
const PORT = 3100;
const MOCK_AI_PORT = 3101;
// The conversation tests drive a pretend AI (tests/e2e/mock-ai.ts) so each can
// choose exactly what "the AI" says. E2E_REAL_AI=1 uses the real AI from .env instead.
export const realAi = process.env.E2E_REAL_AI === "1";
// E2E_BUILT=1 tests the finished build (run `bun run build` first) instead of the
// dev server: far less memory, and closer to what is deployed.
const built = process.env.E2E_BUILT === "1";
// No real Telnyx key yet: the test app trusts a test-only key the tests sign with.
export const usingTestTelnyxKey = !process.env.TELNYX_PUBLIC_KEY?.trim();
if (usingTestTelnyxKey) process.env.E2E_TELNYX_TEST_KEY = "1";

export default defineConfig({
  testDir: "tests/e2e",
  // One at a time: the tests share one database and one API key's rate limit,
  // and a laptop far from the database shouldn't be asked to run them in parallel.
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 20_000,
    navigationTimeout: 60_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: `bun tests/e2e/mock-ai.ts`,
      url: `http://localhost:${MOCK_AI_PORT}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { MOCK_AI_PORT: String(MOCK_AI_PORT) },
    },
    {
    // Its own copy on a fixed port: --strictPort fails loudly if the port is
    // taken, instead of silently testing some other copy of the app.
    command: built ? "node .output/server/index.mjs" : `bunx vite dev --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...(process.env as Record<string, string>),
      SMS_MODE: "simulate",
      ...(built ? { PORT: String(PORT) } : {}),
      ...(usingTestTelnyxKey ? { TELNYX_PUBLIC_KEY: TEST_TELNYX_PUBLIC_KEY } : {}),
      ...(realAi
        ? {}
        : { AI_BASE_URL: `http://localhost:${MOCK_AI_PORT}/v1`, AI_API_KEY: "mock", AI_MODEL: "mock-model", AI_FALLBACK_MODEL: "" }),
    },
    },
  ],
});
