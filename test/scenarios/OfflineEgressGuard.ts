/*
 * Exports:
 * - default OfflineEgressGuard: keep a scenario that runs a real provider binary off the internet. `start` refuses unless this
 *   process cannot reach any public host (so only a no-network sandbox can run it, and every child inherits that), then serves a
 *   loopback proxy that denies and records every connection a proxied child attempts.
 */
import http from "node:http";
import net from "node:net";

/** Public anycast resolvers and a Google frontend: any one connecting means this process has internet. */
const PROBES = [["8.8.8.8", 443], ["1.1.1.1", 443], ["142.250.70.10", 443], ["8.8.8.8", 53]] as const;
const PROBE_TIMEOUT_MS = 5_000;

export interface EgressAttempt { kind: "connect" | "http"; target: string }

function connects(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = net.connect({ host, port, timeout: PROBE_TIMEOUT_MS });
    const done = (connected: boolean) => { socket.destroy(); resolve(connected); };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export default class OfflineEgressGuard {
  private readonly recorded: EgressAttempt[] = [];

  private constructor(private readonly server: http.Server, readonly proxyUrl: string) {
    server.on("request", (request, response) => {
      this.recorded.push({ kind: "http", target: `${request.method} ${request.url}` });
      response.writeHead(403).end("Denied: this scenario runs offline.");
    });
    server.on("connect", (request, socket) => {
      this.recorded.push({ kind: "connect", target: request.url ?? "" });
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
  }

  static async start(signal: AbortSignal) {
    const reached: string[] = [];
    await Promise.all(PROBES.map(async ([host, port]) => { if (await connects(host, port)) reached.push(`${host}:${port}`); }));
    const fetched = await fetch("https://www.google.com", { signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) })
      .then(() => true, () => false);
    if (fetched) reached.push("https://www.google.com");
    if (reached.length) {
      throw new Error(`This scenario runs a real provider binary and must have no internet, but it reached ${reached.join(", ")}. `
        + "Run it inside the no-network sandbox.");
    }
    const server = http.createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    return new OfflineEgressGuard(server, `http://127.0.0.1:${port}`);
  }

  /** Every connection a proxied child attempted; all were denied. */
  get attempts(): readonly EgressAttempt[] { return this.recorded; }

  async close() {
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}
