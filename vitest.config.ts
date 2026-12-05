import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // `.tsx` is included for the browser-half component specs, which render
    // their component through react-dom/server.
    include: ['tests/**/*.spec.{ts,tsx}'],
    environment: 'node',
    pool: 'forks',
    // The Loader composition suite spawns an independent Node process and
    // cold-loads the 0.2.3 host packages from disk; the default 5 s budget is
    // below that process's startup on a slow filesystem.
    testTimeout: 30_000,
  },
})
