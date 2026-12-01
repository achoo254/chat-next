// The way in from the user's other devices: a Tunelo "machine" tunnel to the
// local WebSocket server, signed in with the user's own account (the one
// session of identity/session.ts, from `tunelo login`). The relay only sees
// sealed frames. The same tunnel carries Localman's requests for localhost
// (path `/.tunelo/forward`, tunnels/forward.ts) when its server says it gates
// them (feature `local-forward` of the connection).
import { hostname } from "node:os";
import { type AuthResult, TunnelAuthError, TunnelClient, stopsReconnecting } from "@tunelo/client";
import { accountKeyFor } from "./identity/credentials.ts";
import { identitySession } from "./identity/session.ts";

export const TUNNEL_SERVER = process.env.TUNELO_MACHINE_TUNNEL_SERVER ?? "https://tunnel.hoandat.com";

export function isSignedIn(dir: string): boolean {
  return identitySession(dir).info() !== undefined;
}

/** wss:// address devices connect to, from the tunnel's public https:// URL. */
export function toWebSocketUrl(publicUrl: string): string {
  const u = new URL(publicUrl);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/";
  return u.toString();
}

/** Backoff of the first connect, the same bounds as the client's own reconnect loop. */
export const FIRST_CONNECT_RETRY = { baseMs: 1_000, maxMs: 30_000 } as const;

export type TunnelEvents = {
  /** Connected (again): the devices' address, and the features the server named for this connection. */
  onUrl: (wssUrl: string, features: readonly string[]) => void;
  /** The connection dropped (it reconnects) or was refused. */
  onDown?: () => void;
  /** The relay refused for good (sign-in expired, quota, held name). */
  onFatal: (code: string, message: string) => void;
  log: (line: string) => void;
};

/**
 * Opens the machine tunnel of `deviceId`. It never asks for a subdomain: the
 * relay derives it from the signed-in account and `deviceId`, and refuses for
 * good any other name asked for (one kept from before the machine was added
 * again would hold the new machine offline).
 */
export function openTunnel(opts: { dir: string; localPort: number; deviceId: string }, ev: TunnelEvents): () => void {
  const client = new TunnelClient({
    serverUrl: TUNNEL_SERVER,
    getApiKey: accountKeyFor(TUNNEL_SERVER, opts.dir),
    kind: "machine",
    deviceId: opts.deviceId,
    deviceName: hostname(),
    // Requests go to the device link's local server; the relay is not told
    // that port: the machine tunnel serves no port of the user's own.
    localPort: opts.localPort,
    reportLocalPort: false,
    localHost: "127.0.0.1",
  });
  client.on("connected", (r: AuthResult) => {
    if (r.url) ev.onUrl(toWebSocketUrl(r.url), r.features ?? []);
  });
  client.on("disconnected", () => {
    ev.onDown?.();
    ev.log("tunnel disconnected; reconnecting");
  });
  client.on("error", (err: Error) => {
    if (stopsReconnecting(err, "machine") && err instanceof TunnelAuthError) {
      ev.onDown?.();
      ev.onFatal(err.code ?? "TUNNEL", err.message);
    } else ev.log(`tunnel error: ${err.message}`);
  });

  // The client retries on its own only after a connection it was granted
  // drops. A first connect that fails (the relay could not verify the token
  // right now, the network is not up yet after a restart) is ours to retry:
  // without this the machine stayed offline until the service restarted.
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay: number = FIRST_CONNECT_RETRY.baseMs;
  let lastFailure = "";
  const connect = (): void => {
    client.connect().then(
      () => {
        lastFailure = "";
      },
      (err: Error) => {
        if (closed) return;
        ev.onDown?.();
        if (stopsReconnecting(err, "machine") && err instanceof TunnelAuthError) {
          ev.onFatal(err.code ?? "TUNNEL", err.message);
          return;
        }
        const failure = err instanceof TunnelAuthError ? `refused (${err.code ?? "TUNNEL"}): ${err.message}` : err.message;
        // One line per kind of failure, not one per attempt while it lasts.
        if (failure !== lastFailure) ev.log(`tunnel ${failure}; trying again`);
        lastFailure = failure;
        const wait = Math.round(delay * (0.5 + Math.random() / 2));
        delay = Math.min(delay * 2, FIRST_CONNECT_RETRY.maxMs);
        retry = setTimeout(connect, wait);
        retry.unref?.();
      },
    );
  };
  connect();
  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    client.disconnect();
  };
}
