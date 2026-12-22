import { defineConfig } from 'vitest/config';

// One file at a time: each drives real browsers and several servers.
export default defineConfig({ test: { globalSetup: './test/global-setup.ts', testTimeout: 30_000, fileParallelism: false } });
