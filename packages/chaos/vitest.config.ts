import { defineConfig } from 'vitest/config';

// The background jobs span every organization, so test files must not run side by side.
export default defineConfig({ test: { globalSetup: './test/global-setup.ts', fileParallelism: false, testTimeout: 300_000 } });
