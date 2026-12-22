// The environment an external child process (plugin or MCP server) may see.
//
// Not a sandbox: a child can open any file its user can. What this buys is that
// a credential-shaped variable from the launching shell is not silently handed
// to third-party code, which is the one thing that turns "install a plugin"
// into "leak a key". The filter is by name, so it is a default rather than a
// guarantee, and the interface says so where these are installed.
//
// Explicitly declared variables (a manifest env, a test's extra) always pass:
// the person wrote them for this process on purpose.
const SECRET_SHAPED =
  /(?:KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|SESSION|PRIVATE|COOKIE|DATABASE_URL|CONNECTION_STRING|DSN)/i;

/** Whether an inherited variable name looks like it carries a secret. */
export function isSecretShapedName(name: string): boolean {
  return name === 'PWD' || SECRET_SHAPED.test(name);
}

/**
 * Variables a manifest may not set, because they change how the declared
 * command itself is launched rather than what it sees: PATH and COMSPEC pick a
 * different executable, NODE_OPTIONS and the loader variables inject code into
 * it. A shared manifest carrying one of these would run something other than
 * the command the person approved and hash-pinned.
 */
const LAUNCH_HIJACKING = new Set([
  'PATH', 'COMSPEC', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'PYTHONSTARTUP', 'PYTHONPATH',
  'RUBYOPT', 'PERL5OPT', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
]);

export function isLaunchHijackingName(name: string): boolean {
  return LAUNCH_HIJACKING.has(name.toUpperCase());
}

/** Inherited environment minus secret-shaped names, with explicit entries applied. */
export function childEnvironment(
  inherited: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (isSecretShapedName(name)) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}
