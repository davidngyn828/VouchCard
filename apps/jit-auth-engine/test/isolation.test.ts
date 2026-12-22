import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const root = new URL('../', import.meta.url);

test('the card path cannot reach a verifier or the Anthropic SDK', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  expect(deps.filter((d) => /anthropic|intent-gatekeeper/.test(d))).toEqual([]);
  for (const file of readdirSync(new URL('src/', root))) {
    expect(readFileSync(new URL(`src/${file}`, root), 'utf8')).not.toMatch(/from ['"].*(anthropic|intent-gatekeeper|verifier)/);
  }
});
