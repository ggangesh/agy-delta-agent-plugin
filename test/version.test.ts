import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { VERSION } from '../src/version.ts';

test('the reported version matches package.json', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  assert.equal(
    VERSION,
    manifest.version,
    'src/version.ts and package.json disagree; bump both so `agy-delta version` reports what npm installed',
  );
});
