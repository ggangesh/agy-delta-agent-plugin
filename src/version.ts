/**
 * The version `agy-delta version` reports and npm publishes.
 *
 * `test/version.test.ts` fails when this and `package.json` disagree: the registry entry pins an
 * exact version, so a stale constant would ship a lie.
 */
export const VERSION = '0.1.0';
