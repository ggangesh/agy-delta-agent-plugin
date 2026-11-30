import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { childEnvironment } from '../src/env.ts';

const parts = (environment: NodeJS.ProcessEnv): string[] =>
  (environment['PATH'] ?? '').split(delimiter);

test('adds the usual install locations after the PATH it was given', () => {
  const environment = childEnvironment({ PATH: '/usr/bin:/bin', HOME: '/Users/someone' });
  assert.equal(parts(environment)[0], '/usr/bin', 'the user PATH keeps its precedence');
  assert.deepEqual(parts(environment).slice(0, 2), ['/usr/bin', '/bin']);
  assert.ok(parts(environment).includes(join(homedir(), '.local', 'bin')));
  assert.ok(parts(environment).includes('/usr/local/bin'));
  assert.equal(environment['HOME'], '/Users/someone', 'everything else is passed through');
});

test('does not duplicate a directory the PATH already has', () => {
  const local = join(homedir(), '.local', 'bin');
  const environment = childEnvironment({ PATH: ['/opt/homebrew/bin', local, '/usr/bin'].join(delimiter) });
  const list = parts(environment);
  assert.equal(list.filter((entry) => entry === local).length, 1);
  assert.equal(list.filter((entry) => entry === '/opt/homebrew/bin').length, 1);
});

test('rebuilds PATH with the platform separator and drops empty entries', () => {
  const environment = childEnvironment({ PATH: ['/usr/bin', '', '/bin'].join(delimiter) });
  assert.equal(parts(environment).includes(''), false);
  assert.equal((environment['PATH'] ?? '').split(delimiter).join(delimiter), environment['PATH']);
  assert.deepEqual(parts(environment).slice(0, 2), ['/usr/bin', '/bin']);
});

test('copes with no PATH at all', () => {
  const list = parts(childEnvironment({ HOME: '/tmp' }));
  assert.equal(list.includes(''), false, 'no empty entry, which would mean the current directory');
  assert.ok(list.includes(join(homedir(), '.local', 'bin')));
});
