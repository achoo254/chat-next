// Two machines of one account in a test (ADR 0048): the machine others link
// to, serving Connections over in-memory sockets, and machine A's dialer
// reaching such machines by their tunnel address. stopPeers() ends what a
// test opened.
import { join } from "node:path";
import { type KeyPair, generateKeyPair, toBase64Url } from "@achoo254/chat-remote-protocol";
import { ConfigStore, type SiblingMachine } from "../../src/config.ts";
import { DeviceTrust } from "../../src/device-trust.ts";
import { Connection, type LinkContext } from "../../src/link/connection.ts";
import { MachineDialer, type PeerSocket } from "../../src/machine-peer/dialer.ts";
import { fakeProvider } from "../fake-provider.ts";
import { makeCore, tempDir } from "../harness.ts";

export const TUNNEL_HOST = "tunnel.example";

const stops: (() => Promise<void> | void)[] = [];

/** Ends the dialers and cores the helpers opened. */
export async function stopPeers(): Promise<void> {
  for (const s of stops.splice(0)) await s();
}

export function sibling(key: KeyPair | Uint8Array, id: string, name: string, tunnelUrl = `wss://m-${id}.${TUNNEL_HOST}`): SiblingMachine {
  const pub = key instanceof Uint8Array ? key : key.publicKey;
  return { id, name, os: "darwin", key: toBase64Url(pub), tunnelUrl, serviceUser: "dat" };
}

/** A machine (the one others link to): its config, key, and the connections it served; `extra` adds to each connection's context. */
export async function machine(extra: Partial<LinkContext> = {}) {
  const { core, audit } = makeCore([fakeProvider()]);
  stops.push(() => core.stop());
  const config = new ConfigStore(join(tempDir(), "cfg"));
  const key = await generateKeyPair(true);
  const trust = new DeviceTrust({ config });
  const opened: string[] = [];
  const connections: Connection[] = [];
  // Synced now: a list never synced refuses every handshake.
  config.syncTrustedDevices([]);
  /** A socket to this machine, as the dialer of another machine opens it. */
  const socket = async (): Promise<PeerSocket> => {
    let onMessage: (d: Uint8Array) => void = () => undefined;
    const closes: (() => void)[] = [];
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const cb of closes.splice(0)) queueMicrotask(cb);
    };
    const conn = new Connection(
      {
        // As a WebSocket does, what was sent before the close still arrives.
        send: (d) => {
          if (!closed) queueMicrotask(() => onMessage(d));
        },
        close,
      },
      {
        core,
        config,
        audit,
        machineKey: () => key,
        trust,
        machineInfo: async () => {
          throw new Error("unused");
        },
        isSensitive: () => false,
        onPing: () => undefined,
        onSiblingOpened: (k) => opened.push(toBase64Url(k)),
        ...extra,
      },
    );
    connections.push(conn);
    return {
      send: (d) => queueMicrotask(() => !closed && conn.receive(d)),
      close: () => {
        conn.close();
        close();
      },
      onMessage: (cb) => {
        onMessage = cb;
      },
      onClose: (cb) => {
        if (closed) cb();
        else closes.push(cb);
      },
    };
  };
  return { core, config, key, trust, audit, opened, connections, socket };
}

export type TestMachine = Awaited<ReturnType<typeof machine>>;

/** Machine A's dialer, reaching the machines of `world` by their tunnel address. */
export async function dialerOf(world: Record<string, TestMachine>, onKeyChanged: (m: SiblingMachine) => void = () => undefined) {
  const config = new ConfigStore(join(tempDir(), "cfg-a"));
  const key = await generateKeyPair(true);
  const dialer = new MachineDialer({
    config,
    machineKey: () => key,
    tunnelHost: TUNNEL_HOST,
    openSocket: async (url) => {
      const target = world[url];
      if (!target) throw new Error("no such tunnel");
      return target.socket();
    },
    onKeyChanged,
  });
  stops.push(() => dialer.stop());
  return { config, key, dialer };
}
