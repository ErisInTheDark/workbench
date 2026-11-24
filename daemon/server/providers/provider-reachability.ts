/*
 * Exports:
 * - probeHttpsHosts: whether any of these hosts accepts a TLS-port TCP connection within a short timeout.
 */
import { connect } from "node:net";

const HTTPS_PORT = 443;
const PROBE_TIMEOUT_MS = 5_000;

function probeHost(host: string) {
  return new Promise<boolean>(resolve => {
    const socket = connect({ host, port: HTTPS_PORT });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** DNS failure, refusal and timeout all read as unreachable; nothing is sent over the connection. */
export async function probeHttpsHosts(hosts: readonly string[]) {
  const results = await Promise.all(hosts.map(probeHost));
  return results.includes(true);
}
