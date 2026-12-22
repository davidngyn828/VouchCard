import { defineConfig } from 'vitest/config';

// Test files start real services on fixed ports: they must not run side by side.
export default defineConfig({ test: { globalSetup: './test/global-setup.ts', fileParallelism: false, testTimeout: 120_000, hookTimeout: 120_000 } });
