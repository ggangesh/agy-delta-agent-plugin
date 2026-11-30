/**
 * Recognising "Delta is not reachable right now" in what the CLI says.
 *
 * The CLI and app produce these when the app is not running, when the local socket cannot be
 * reached, or when the app has hit its CLI connection limit. They are worth naming in `/delta
 * status`, because retrying silently is indistinguishable from recording normally.
 */
const UNAVAILABLE = [
  /app_unavailable/i,
  /cannot contact delta app/i,
  /connection limit/i,
  /cli_connection_limit/i,
  /app is not running/i,
];

/** The phrase that marks the message as unreachable, or null when it is an ordinary failure. */
export const deltaUnavailableReason = (message: string): string | null => {
  for (const pattern of UNAVAILABLE) {
    const match = pattern.exec(message);
    if (match) return match[0].toLowerCase();
  }
  return null;
};
