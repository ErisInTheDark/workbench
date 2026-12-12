/*
 * Exports:
 * - partitionReloadScopes: route reload scopes, with process replacement subsuming narrower work.
 */
function subsumed(scopes: string[], wide: string) {
  return scopes.includes(wide) ? [wide] : scopes;
}

/** Dependency installs are not routed here: they run first, and their reloads come from the dirt left after them. */
export function partitionReloadScopes(scopes: readonly string[]) {
  const client = scopes.filter((scope) => scope.startsWith("client:"));
  const host = scopes.filter((scope) => scope.startsWith("host:"));
  const server = scopes.filter((scope) => !scope.startsWith("client:") && !scope.startsWith("host:"));
  return {
    client: [...subsumed(host, "host:process"), ...subsumed(client, "client:process")],
    server: subsumed(server, "server:process"),
  };
}
