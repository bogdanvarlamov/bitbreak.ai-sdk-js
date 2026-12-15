// Versions. The SDK, the daemon and the MCP server share one version line: every 0.2.x release of
// one works with every 0.2.x release of the others. The protocol version names that line, and every
// colony's genesis records it.

export const SDK_VERSION = '0.2.0';

/** The protocol version this SDK implements. A node opens only colonies whose genesis names it. */
export const PROTOCOL = 'bitbreak/0.2';

/** The version line, major and minor, shared by every compatible package. */
export function versionLine(version: string): string {
  const [major, minor] = version.replace(/^bitbreak\//, '').split('.');
  return `${major}.${minor}`;
}
