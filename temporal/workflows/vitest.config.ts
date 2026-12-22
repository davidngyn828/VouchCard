import { defineConfig } from 'vitest/config';

// The sweep spans every organization, so its test files must not run side by side.
export default defineConfig({ test: { globalSetup: './test/global-setup.ts', fileParallelism: false, testTimeout: 120_000 } });
