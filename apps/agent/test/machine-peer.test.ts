// Machines of one account link to each other (ADR 0048): the account's other
// machines come with each heartbeat; one of them shakes hands as a device
// does and gets in as a sibling, which may ask only what a machine may (a
// ping in this release) and hears nothing the machine announces. The dialer
// opens such links with the machine's own key, remembers the key it saw,
// and refuses a machine whose key changed until `tunelo machines trust`.
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ErrorReason, type Frame, FrameSchema, HandshakeErrorCode } from "@achoo254/chat-proto/remote/remote";
import { type KeyPair, generateKeyPair, startHandshake, toBase64Url } from "@achoo254/chat-remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { machinesListCommand, machinesTrustCommand, MACHINES_ROUTES } from "../src/commands/machines.ts";
import type { Terminal } from "../src/commands/mcp-local-writes.ts";
import { ConfigStore, type SiblingMachine } from "../src/config.ts";
import { DeviceTrust } from "../src/device-trust.ts";
import { Connection } from "../src/link/connection.ts";
import { DialError, type FrameBody, MachineDialer, type PeerSocket } from "../src/machine-peer/dialer.ts";
import { PushCoalescer } from "../src/machine-peer/push-coalescer.ts";
import { AuditLog } from "../src/safety/audit-log.ts";
import { fakeProvider } from "./fake-provider.ts";
import { makeCore, tempDir } from "./harness.ts";
import { trustDevice } from "./support/trusted-devices.ts";

process.env.TUNELO_KEYSTORE = "file";

const TUNNEL_HOST = "tunnel.example";

function sibling(key: KeyPair | Uint8Array, id: string, name: string, tunnelUrl = `wss://m-${id}.${TUNNEL_HOST}`): SiblingMachine {
  const pub = key instanceof Uint8Array ? key : key.publicKey;
  return { id, name, os: "darwin", key: toBase64Url(pub), tunnelUrl, serviceUser: "dat" };
}

/** A machine (the one others link to): its config, key, and the connections it served. */
async function machine() {
  const { core, audit } = makeCore([fakeProvider()]);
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
  return { core, config, key, trust, opened, connections, socket };
}

type TestMachine = Awaited<ReturnType<typeof machine>>;

const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of stops.splice(0)) await s();
});

/** Machine A's dialer, reaching the machines of `world` by their tunnel address. */
async function dialerOf(world: Record<string, TestMachine>, onKeyChanged: (m: SiblingMachine) => void = () => undefined) {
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

/** A device's link to m, sending requests. */
async function deviceLink(m: TestMachine, device: KeyPair) {
  const socket = await m.socket();
  const inbox: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  socket.onMessage((d) => {
    inbox.push(d);
    wake?.();
  });
  const next = async () => {
    for (;;) {
      const d = inbox.shift();
      if (d) return d;
      await new Promise<void>((r) => (wake = r));
    }
  };
  const hs = await startHandshake({ device, expectedMachineKey: m.key.publicKey });
  socket.send(hs.hello);
  const { session } = await hs.finish(await next());
  const request = async (id: string, body: FrameBody): Promise<Frame["body"]> => {
    socket.send(session.seal(create(FrameSchema, { id, body })));
    for (;;) {
      const f = session.open(await next());
      if (f.id === id) return f.body;
    }
  };
  return { session, request };
}

describe("the account's other machines in the config", () => {
  it("stores them, reports who was added and who left, keeps the ones that left as revoked, and finds them by name or id", async () => {
    const config = new ConfigStore(join(tempDir(), "cfg"));
    const [pc, mac] = await Promise.all([generateKeyPair(), generateKeyPair()]);
    const first = config.syncSiblingMachines([sibling(pc, "6", "PC"), sibling(mac, "7", "Mac mini")]);
    expect(first.added.map((m) => m.name)).toEqual(["PC", "Mac mini"]);
    expect(config.machineStatus(pc.publicKey)).toBe("sibling");
    expect(config.findSibling("pc")?.id).toBe("6");
    expect(config.findSibling("7")?.name).toBe("Mac mini");
    expect(config.findSibling("laptop")).toBeUndefined();

    config.pinMachineKey("6", toBase64Url(pc.publicKey));
    expect(config.machineKeyState(sibling(pc, "6", "PC"))).toBe("known");
    expect(config.machineKeyState(sibling(mac, "6", "PC"))).toBe("changed");
    expect(config.machineKeyState(sibling(mac, "7", "Mac mini"))).toBe("new");

    const second = config.syncSiblingMachines([sibling(mac, "7", "Mac mini")]);
    expect(second).toEqual({ added: [], removed: [expect.objectContaining({ id: "6" })] });
    expect(config.machineStatus(pc.publicKey)).toBe("revoked");
    // A removed machine never comes back under its id: its pin goes with it.
    expect(config.machineKeyPin("6")).toBeUndefined();
  });

  it("takes control characters out of what another machine named itself", async () => {
    const config = new ConfigStore(join(tempDir(), "cfg"));
    const pc = await generateKeyPair();
    config.syncSiblingMachines([{ ...sibling(pc, "6", "P\u001b[31mC"), serviceUser: "d\nat" }]);
    expect(config.siblingMachines()[0]).toMatchObject({ name: "P[31mC", serviceUser: "dat" });
  });
});

describe("a link from another machine of the account", () => {
  it("gets in as a sibling: it may ping, is refused everything a device may ask, and hears nothing announced", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const { key: aKey } = await dialerOf({});
    b.config.syncSiblingMachines([sibling(aKey, "5", "PC")]);
    const link = await deviceLink(b, aKey);
    expect(await link.request("1", { case: "ping", value: {} })).toMatchObject({ case: "pong" });
    expect(b.opened).toEqual([toBase64Url(aKey.publicKey)]);
    for (const body of [
      { case: "threadList", value: {} },
      { case: "machineInfoRequest", value: {} },
      { case: "auditList", value: {} },
      { case: "termOpen", value: {} },
    ] as const) {
      const answer = await link.request(body.case, body);
      expect(answer).toMatchObject({ case: "error", value: { reason: ErrorReason.UNSUPPORTED_REQUEST } });
    }
    const conn = b.connections[0];
    expect(conn?.isSibling).toBe(true);
    // Not a device: never reported as a connected device, never announced to.
    expect(conn?.deviceKey).toBeUndefined();
    conn?.announce({ case: "chatInboxState", value: {} });
    expect(await link.request("2", { case: "ping", value: {} })).toMatchObject({ case: "pong" });
  });

  it("a machine the account dropped hears REVOKED; a device keeps the device's powers", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const a = await generateKeyPair();
    b.config.syncSiblingMachines([sibling(a, "5", "PC")]);
    b.config.syncSiblingMachines([]);
    const failed = await deviceLink(b, a).catch((e: unknown) => e);
    expect((failed as { code?: unknown }).code).toBe(HandshakeErrorCode.REVOKED);

    const phone = await generateKeyPair();
    trustDevice(b.config, phone.publicKey, "phone");
    const device = await deviceLink(b, phone);
    expect(await device.request("1", { case: "threadList", value: {} })).toMatchObject({ case: "threadListResult" });
    expect(b.connections.at(-1)?.isSibling).toBe(false);
  });
});

describe("the dialer", () => {
  it("links to another machine of the account, shares the link, and remembers the machine's key", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const target = sibling(b.key, "7", "Mac mini");
    const a = await dialerOf({ [target.tunnelUrl]: b });
    b.config.syncSiblingMachines([sibling(a.key, "5", "PC")]);
    a.config.syncSiblingMachines([target]);

    const link = await a.dialer.link("mac mini");
    expect(await link.request({ case: "ping", value: {} })).toMatchObject({ case: "pong" });
    expect(await link.request({ case: "threadList", value: {} })).toMatchObject({ case: "error" });
    expect(await a.dialer.link("7")).toBe(link);
    expect(a.dialer.openCount).toBe(1);
    expect(a.config.machineKeyPin("7")).toBe(target.key);
  });

  it("refuses a machine whose key changed, with one push a window, until its key is taken", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const target = sibling(b.key, "7", "Mac mini");
    const changed: string[] = [];
    const a = await dialerOf({ [target.tunnelUrl]: b }, (m) => changed.push(m.name));
    b.config.syncSiblingMachines([sibling(a.key, "5", "PC")]);
    a.config.syncSiblingMachines([target]);
    a.config.pinMachineKey("7", toBase64Url((await generateKeyPair()).publicKey));

    const err = await a.dialer.link("Mac mini").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DialError);
    expect((err as DialError).reason).toBe("key_changed");
    expect(changed).toEqual(["Mac mini"]);
    expect(b.connections).toHaveLength(0);

    a.config.pinMachineKey("7", target.key);
    const link = await a.dialer.link("Mac mini");
    expect(await link.request({ case: "ping", value: {} })).toMatchObject({ case: "pong" });
  });

  it("refuses a machine that answers with another key than the account lists", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const other = await generateKeyPair();
    const target = sibling(other, "7", "Mac mini");
    const changed: string[] = [];
    const a = await dialerOf({ [target.tunnelUrl]: b }, (m) => changed.push(m.name));
    b.config.syncSiblingMachines([sibling(a.key, "5", "PC")]);
    a.config.syncSiblingMachines([target]);
    const err = (await a.dialer.link("Mac mini").catch((e: unknown) => e)) as DialError;
    expect(err.reason).toBe("key_changed");
    expect(changed).toEqual(["Mac mini"]);
    expect(a.config.machineKeyPin("7")).toBeUndefined();
  });

  it("names why a link did not open: unknown machine, offline, a tunnel elsewhere, or refused by a machine that does not list this one", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const target = sibling(b.key, "7", "Mac mini");
    const a = await dialerOf({ [target.tunnelUrl]: b });
    const [off, elsewhere] = await Promise.all([generateKeyPair(), generateKeyPair()]);
    a.config.syncSiblingMachines([target, sibling(off, "8", "Off", ""), sibling(elsewhere, "9", "Elsewhere", "wss://m-9.tunnel.evil.example")]);
    const reason = async (t: string) => ((await a.dialer.link(t).catch((e: unknown) => e)) as DialError).reason;
    expect(await reason("laptop")).toBe("unknown_machine");
    expect(await reason("Off")).toBe("offline");
    expect(await reason("Elsewhere")).toBe("offline");
    // B does not list A (another account, or a list without it yet).
    expect(await reason("Mac mini")).toBe("refused");
  });

  it("closes the links to a machine that left the account", async () => {
    const b = await machine();
    stops.push(() => b.core.stop());
    const target = sibling(b.key, "7", "Mac mini");
    const a = await dialerOf({ [target.tunnelUrl]: b });
    b.config.syncSiblingMachines([sibling(a.key, "5", "PC")]);
    a.config.syncSiblingMachines([target]);
    const link = await a.dialer.link("Mac mini");
    a.dialer.drop(target.key);
    expect(link.isOpen).toBe(false);
    expect(a.dialer.openCount).toBe(0);
    await expect(link.request({ case: "ping", value: {} })).rejects.toBeInstanceOf(DialError);
  });
});

describe("pushes about other machines", () => {
  it("the first event of a machine goes at once; the next ones within 10 minutes go as one at the end", () => {
    vi.useFakeTimers();
    const sent: [string, number][] = [];
    const pushes = new PushCoalescer((key, count) => sent.push([key, count]), 600_000);
    pushes.hit("7");
    pushes.hit("7");
    pushes.hit("7");
    pushes.hit("8");
    expect(sent).toEqual([
      ["7", 1],
      ["8", 1],
    ]);
    vi.advanceTimersByTime(600_000);
    expect(sent.at(-1)).toEqual(["7", 2]);
    // The merged push opened a window: nothing new, nothing more; then a quiet key starts over.
    vi.advanceTimersByTime(600_000);
    expect(sent).toHaveLength(3);
    pushes.hit("7");
    expect(sent.at(-1)).toEqual(["7", 1]);
    pushes.stop();
  });
});

describe("tunelo machines", () => {
  const terminal = (interactive: boolean, answer = "yes") => {
    const out: string[] = [];
    const term: Terminal = { interactive, ask: async () => answer, print: (l) => out.push(l), printError: (l) => out.push(`! ${l}`) };
    return { term, out };
  };

  it("lists the account's other machines with their ssh user and key state", async () => {
    const dir = join(tempDir(), "cfg");
    const config = new ConfigStore(dir);
    const [pc, off] = await Promise.all([generateKeyPair(), generateKeyPair()]);
    config.syncSiblingMachines([sibling(pc, "6", "PC"), sibling(off, "8", "Off", "")]);
    config.pinMachineKey("6", toBase64Url(pc.publicKey));
    const { term, out } = terminal(false);
    const deps = { dir, term, call: async () => undefined, running: async () => false };
    expect(await machinesListCommand(deps, true)).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toEqual({
      machines: [
        { id: "6", name: "PC", os: "darwin", sshUser: "dat", online: true, key: "known" },
        { id: "8", name: "Off", os: "darwin", sshUser: "dat", online: false, key: "new" },
      ],
    });
  });

  it("takes a changed key only from a person at a terminal who types yes, through the service when it runs", async () => {
    const dir = join(tempDir(), "cfg");
    const config = new ConfigStore(dir);
    const pc = await generateKeyPair();
    const listed = sibling(pc, "6", "PC");
    config.syncSiblingMachines([listed]);
    config.pinMachineKey("6", toBase64Url((await generateKeyPair()).publicKey));
    const calls: unknown[] = [];
    const deps = (term: Terminal, running: boolean) => ({ dir, term, call: async (_m: string, _p: string, input?: unknown) => calls.push(input), running: async () => running });

    const script = terminal(false);
    expect(await machinesTrustCommand(deps(script.term, true), "PC")).toBe(1);
    expect(script.out[0]).toMatch(/needs a person at a terminal/);
    const no = terminal(true, "no");
    expect(await machinesTrustCommand(deps(no.term, true), "PC")).toBe(1);
    expect(calls).toEqual([]);

    expect(await machinesTrustCommand(deps(terminal(true).term, true), "pc")).toBe(0);
    expect(calls).toEqual([{ machine: "6" }]);
    // Without the service, the command writes the config and the consent log itself.
    expect(await machinesTrustCommand(deps(terminal(true).term, false), "PC")).toBe(0);
    expect(new ConfigStore(dir).machineKeyPin("6")).toBe(listed.key);
    const audit = new AuditLog(join(dir, "audit.jsonl"));
    expect(audit.list(10).map((e) => e.action)).toContain("machine_key_trust");
  });

  it("the service's route takes the key and writes the consent log", async () => {
    const dir = join(tempDir(), "cfg");
    const config = new ConfigStore(dir);
    const pc = await generateKeyPair();
    config.syncSiblingMachines([sibling(pc, "6", "PC")]);
    const audit = new AuditLog(join(dir, "audit.jsonl"));
    const route = MACHINES_ROUTES["POST /machines/trust"];
    expect(route?.({ machine: { config, audit } }, { machine: "6" })).toEqual({ id: "6", name: "PC" });
    expect(config.machineKeyPin("6")).toBe(toBase64Url(pc.publicKey));
    expect(() => route?.({ machine: { config, audit } }, { machine: "laptop" })).toThrow(/no other machine/);
  });
});



describe("a running machine and another of the account", () => {
  it("serves the link over its WebSocket, and cuts it as soon as the account no longer lists that machine", async () => {
    const { Machine } = await import("../src/machine.ts");
    const { openWebSocket } = await import("../src/machine-peer/dialer.ts");
    const b = new Machine({ config: new ConfigStore(join(tempDir(), "cfg-b")), providers: [fakeProvider()], log: () => undefined });
    const port = await b.start(0);
    stops.push(() => b.stop());
    b.config.syncTrustedDevices([]);
    const target = sibling(b.publicKey, "7", "Mac mini");
    const config = new ConfigStore(join(tempDir(), "cfg-a"));
    const key = await generateKeyPair(true);
    // The tunnel stands in for B's local port here.
    const dialer = new MachineDialer({ config, machineKey: () => key, tunnelHost: TUNNEL_HOST, openSocket: () => openWebSocket(`ws://127.0.0.1:${port}`) });
    stops.push(() => dialer.stop());
    config.syncSiblingMachines([target]);
    b.applySiblingMachines([sibling(key, "5", "PC")]);

    const link = await dialer.link("Mac mini");
    expect(await link.request({ case: "ping", value: {} })).toMatchObject({ case: "pong" });
    expect(b.machineLinksOpen()).toBe(true);
    expect(b.connectedDeviceKeys()).toEqual([]);

    const closed = new Promise<void>((r) => link.onClose(r));
    b.applySiblingMachines([]);
    await closed;
    expect(b.machineLinksOpen()).toBe(false);
    expect(b.audit.list(10).map((e) => `${e.action} ${e.detail}`)).toContain("revoke removed from the account");
    const again = (await dialer.link("Mac mini").catch((e: unknown) => e)) as DialError;
    expect(again.reason).toBe("refused");
  });
});
