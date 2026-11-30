import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Where the tools this process runs are actually installed, in the order they are usually found.
 *
 * Editors started from the Dock or Finder hand an agent a minimal `PATH` (`/usr/bin:/bin:…`), so
 * `agy`, `delta` and `git` are invisible even though they work in the user's terminal. Adding the
 * usual locations for child processes is what makes the plugin work when the editor starts it.
 */
const INSTALL_LOCATIONS = [
  join(homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(homedir(), 'Applications', 'Delta.app', 'Contents', 'MacOS'),
  '/Applications/Delta.app/Contents/MacOS',
];

/**
 * The environment for every child process: ours, with the install locations appended to `PATH`.
 *
 * Appended, not prepended, so a tool the user deliberately put earlier in `PATH` still wins.
 *
 * Split on `path.delimiter`, not `:`. On Windows the separator is `;`, and splitting a
 * `C:\Program Files\...` entry on colons would leave a broken `PATH` behind.
 */
export const childEnvironment = (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const parts = (base['PATH'] ?? '').split(delimiter).filter((entry) => entry.length > 0);
  for (const directory of INSTALL_LOCATIONS) {
    if (!parts.includes(directory)) parts.push(directory);
  }
  return { ...base, PATH: parts.join(delimiter) };
};
