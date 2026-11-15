import { defineConfig } from "@playwright/test";

// Drives the system Chrome (no browser download) against the production build + the real Supabase from .env.
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:3000", channel: "chrome", headless: true, trace: "retain-on-failure" },
  webServer: {
    command: "npx next start -p 3000",
    url: "http://localhost:3000/login",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
