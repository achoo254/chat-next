// Chat or Localman failing never holds back the machine tunnel: a machine that
// already has its place in Chat opens its tunnel at once, whatever Chat or
// Localman answer; a new one opens it as soon as Chat adds it, and links
// itself to Localman then. Each heartbeat hands the account's devices to the
// machine; a removal on the web closes everything until a new sign-in.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { userInfo } from "node:os";
import { ConfigStore, type SiblingMachine, type TrustedDevice } from "../src/config.ts";
import { DeviceTrust } from "../src/device-trust.ts";
import type { Machine } from "../src/machine.ts";

const state = vi.hoisted(() => ({
  opened: [] as string[],
  openedWith: [] as Record<string, unknown>[],
  registerFails: true,
  links: [] as string[],
  beats: [] as { secret: string; connected: number; workCredentials: boolean | undefined; serviceUser: string | undefined }[],
  reply: undefined as undefined | Record<string, unknown>,
  /** The id Chat answers a registration with. */
  registerId: "12",
  /** The current sign-in's generation (identity/session.ts). */
  signIn: "sign-in-1",
  /** Runs as a heartbeat reaches Chat, before Chat looks at its secret. */
  onBeat: undefined as undefined | (() => void),
  /** Secrets Chat no longer knows. */
  staleSecrets: [] as string[],
}));

vi.mock("@tunelo/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tunelo/client")>();
  return {
    ...real,
    linkMachineToApp: async (o: { deviceId: string }) => {
      state.links.push(o.deviceId);
      throw new real.SelfLinkError(503, null);
    },
  };
});

vi.mock("../src/tunnel.ts", () => ({
  TUNNEL_SERVER: "https://tunnel.example",
  isSignedIn: () => true,
  openTunnel: (opts: { deviceId: string }) => {
    state.opened.push(opts.deviceId);
    state.openedWith.push({ ...opts });
    return () => undefined;
  },
}));

vi.mock("../src/identity/session.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/identity/session.ts")>()),
  identitySession: () => ({
    info: () => ({ issuer: "https://auth.example", sub: "acc_1", clientId: "tunelo-agent" }),
    generation: () => state.signIn,
    covers: () => true,
    getAppToken: async () => "token",
    // Renewed just now, so the daily renewal is not due while a test runs.
    lastRenewedAt: () => Date.now(),
    renew: async () => ({ renewed: false, renewedAt: Date.now() }),
  }),
}));

vi.mock("../src/machine-api.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/machine-api.ts")>();
  return {
    ...real,
    registerMachine: async () => {
      if (state.registerFails) throw new real.MachineApiError("failed_precondition", "chat_account_missing: open the chat first");
      return { machineId: state.registerId, machineSecret: "n".repeat(43) };
    },
    heartbeat: async (secret: string, body: { connectedDeviceKeys: Uint8Array[]; workCredentials?: boolean; serviceUser?: string }) => {
      state.beats.push({ secret, connected: body.connectedDeviceKeys.length, workCredentials: body.workCredentials, serviceUser: body.serviceUser });
      const before = state.onBeat;
      state.onBeat = undefined;
      before?.();
      if (state.staleSecrets.includes(secret)) throw new real.MachineApiError("unauthenticated", "missing or invalid machine secret");
      if (!state.reply) throw new Error("Chat is down");
      return state.reply;
    },
    notifyNeedsInput: async () => ({}),
    notifyUsageHint: async () => ({}),
    notifyAdvisorAnswer: async () => ({}),
  };
});

const { goOnline } = await import("../src/online.ts");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tunelo-online-"));
  state.opened = [];
  state.openedWith = [];
  state.registerFails = true;
  state.links = [];
  state.beats = [];
  state.reply = undefined;
  state.registerId = "12";
  state.signIn = "sign-in-1";
  state.onBeat = undefined;
  state.staleSecrets = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type FakeMachine = Machine & {
  applied: TrustedDevice[][];
  siblings: SiblingMachine[][];
  left: number;
  inbox: boolean[];
  inboxSinces: number[];
  analyzes: boolean;
  linksOpen: boolean;
  linksChanged: (() => void) | undefined;
};

function fakeMachine(config: ConfigStore): FakeMachine {
  const fake = {
    config,
    applied: [] as TrustedDevice[][],
    left: 0,
    keyPair: { publicKey: new Uint8Array(32) },
    trust: new DeviceTrust({ config }),
    setNotify: () => undefined,
    setNotifyUsage: () => undefined,
    setNotifyAdvisor: () => undefined,
    setNotifyMachineKeyChanged: () => undefined,
    setNotifyMachineSsh: () => undefined,
    setNotifySessionMessage: () => undefined,
    // No Advisor key: the timed triage and searches by meaning stay idle while a test moves the clock.
    advisorKeys: { status: () => ({ keySet: false }), key: async () => undefined },
    siblings: [] as SiblingMachine[][],
    applySiblingMachines(list: SiblingMachine[]) {
      fake.siblings.push(list);
    },
    linksOpen: false,
    machineLinksOpen: () => fake.linksOpen,
    linksChanged: undefined as (() => void) | undefined,
    setOnMachineLinks(fn: (() => void) | undefined) {
      fake.linksChanged = fn;
    },
    opsReports: { setPoster: () => undefined },
    inbox: [] as boolean[],
    inboxSinces: [] as number[],
    setInboxTriage(named: boolean, _poster: unknown, since = 0) {
      fake.inbox.push(named);
      fake.inboxSinces.push(since);
    },

    connectedDeviceKeys: () => [new Uint8Array(32).fill(9)],
    analyzes: false,
    claudeSignedIn: async () => fake.analyzes,
    applyTrustedDevices(list: TrustedDevice[]) {
      fake.applied.push(list);
      config.syncTrustedDevices(list);
    },
    leftAccount() {
      fake.left++;
    },
    audit: { write: () => undefined },
    localForward: {
      state: () => ({ enabled: true, available: false, blockedPorts: [] }),
      tunnelConnected: () => undefined,
      tunnelDisconnected: () => undefined,
    },
  };
  // Only these members are reached while going online.
  return fake as unknown as FakeMachine;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("going online", () => {
  test("a machine with a place in Chat opens its tunnel although Chat fails", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    const online = goOnline(fakeMachine(config), 1234, () => undefined);
    await settle();
    expect(state.opened).toEqual(["tunelo.5"]);
    // Already in Chat: nothing to register, and a heartbeat that failed changes nothing.
    expect(online.registration.report().chat.status).toBe("ok");
    expect(state.beats.length).toBeGreaterThan(0);
    expect(state.links).toEqual(["tunelo.5"]);
    expect(online.registration.report().localman.status).toBe("waiting");
    online.stop();
  });

  test("a new machine waits for Chat without failing, then opens its tunnel once added", async () => {
    const config = new ConfigStore(dir);
    const online = goOnline(fakeMachine(config), 1234, () => undefined);
    await settle();
    expect(state.opened).toEqual([]);
    expect(online.registration.report().chat.status).toBe("waiting");
    state.registerFails = false;
    online.registration.retryNow();
    await settle();
    expect(state.opened).toEqual(["tunelo.12"]);
    expect(state.links).toEqual(["tunelo.12"]);
    online.stop();
  });

  test("a machine added again opens the tunnel of its new id, never the name its old id held", async () => {
    // Removed on the web as machine 1, added again by `tunelo login` as
    // machine 3: the config still holds the subdomain machine 1's tunnel got.
    // The relay derives the name from the account and the device id and
    // refuses any other, which held the machine offline for good.
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "3";
      c.machineSecret = "o".repeat(43);
      c.subdomain = "m-708503bbc4a9c5958a61b600e9274c";
    });
    const online = goOnline(fakeMachine(config), 1234, () => undefined);
    await settle();
    expect(state.opened).toEqual(["tunelo.3"]);
    expect(state.openedWith[0]).not.toHaveProperty("subdomain");
    online.stop();
  });
});

describe("heartbeats", () => {
  const device: TrustedDevice = { key: "k".repeat(43), name: "phone", platform: "ios", createdAt: 1_000 };

  test("hand the account's devices to the machine and report the connected ones", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device], inboxTriage: true, inboxTriageSince: 1_795_000_000_000 };
    const m = fakeMachine(config);
    const online = goOnline(m, 1234, () => undefined);
    await settle();
    expect(m.applied.at(-1)).toEqual([device]);
    expect(state.beats.at(-1)).toEqual({ secret: "o".repeat(43), connected: 1, workCredentials: false, serviceUser: userInfo().username });
    // The heartbeat says whether this machine sorts the inbox; going offline stops it.
    expect(m.inbox.at(-1)).toBe(true);
    expect(m.inboxSinces.at(-1)).toBe(1_795_000_000_000);
    online.stop();
    expect(m.inbox.at(-1)).toBe(false);
  });

  test("hand the account's other machines to the machine, and beat every 10 s while a link to or from one is open", async () => {
    vi.useFakeTimers();
    try {
      const config = new ConfigStore(dir);
      config.update((c) => {
        c.machineId = "5";
        c.machineSecret = "o".repeat(43);
      });
      const pc: SiblingMachine = { id: "6", name: "PC", os: "win32", key: "p".repeat(43), tunnelUrl: "wss://m-6.tunnel.example", serviceUser: "dat" };
      state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [], siblingMachines: [pc] };
      const m = fakeMachine(config);
      const online = goOnline(m, 1234, () => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.siblings.at(-1)).toEqual([pc]);
      const quiet = state.beats.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(state.beats.length).toBe(quiet);
      // A link opens: the next beat comes 10 s later, and every 10 s after.
      m.linksOpen = true;
      m.linksChanged?.();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(state.beats.length).toBe(quiet + 1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(state.beats.length).toBe(quiet + 2);
      // It closes: back to once a minute.
      m.linksOpen = false;
      m.linksChanged?.();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(state.beats.length).toBe(quiet + 2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.beats.length).toBe(quiet + 3);
      online.stop();
      expect(m.linksChanged).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("say the machine can run reply analyses whenever a Claude account is signed in, as older webs list machines by it", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device] };
    const m = fakeMachine(config);
    m.analyzes = true;
    const online = goOnline(m, 1234, () => undefined);
    await settle();
    expect(state.beats.at(-1)?.workCredentials).toBe(true);
    online.stop();
  });

  test("a device the machine does not know makes it beat at once", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [] };
    const m = fakeMachine(config);
    const online = goOnline(m, 1234, () => undefined);
    await settle();
    const before = state.beats.length;
    expect(await m.trust.check(new Uint8Array(32).fill(3))).toBe("unknown");
    expect(state.beats.length).toBe(before + 1);
    online.stop();
  });

  test("a removal on the web closes every link and stops; a new sign-in adds the machine with a new secret", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: true, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [] };
    const m = fakeMachine(config);
    const online = goOnline(m, 1234, () => undefined);
    await settle();
    expect(m.left).toBe(1);
    expect(config.get()).toMatchObject({ machineRemoved: true });
    expect(config.get().machineSecret).toBeUndefined();
    expect(online.registration.report().chat.status).toBe("off");

    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device] };
    state.registerFails = false;
    online.registration.retryNow(true);
    await settle();
    await settle();
    expect(state.opened).toEqual(["tunelo.5", "tunelo.12"]);
    expect(state.beats.at(-1)?.secret).toBe("n".repeat(43));
    online.stop();
  });
  test("after a new sign-in the running service registers again and beats with the new secret at once, keeping its tunnel", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device] };
    state.registerFails = false;
    state.registerId = "5";
    const m = fakeMachine(config);
    const online = goOnline(m, 1234, () => undefined);
    await settle();
    expect(config.get().machineSignIn).toBe("sign-in-1");
    expect(state.beats.at(-1)?.secret).toBe("o".repeat(43));

    // `tunelo login` signed in again: Chat replaces the machine's grant and secret.
    state.signIn = "sign-in-2";
    state.staleSecrets = ["o".repeat(43)];
    online.registration.retryNow(true);
    await settle();
    expect(config.get()).toMatchObject({ machineId: "5", machineSecret: "n".repeat(43), machineSignIn: "sign-in-2" });
    const beats = state.beats.length;
    expect(await m.trust.check(new Uint8Array(32).fill(4))).toBe("unknown");
    expect(state.beats.slice(beats).map((b) => b.secret)).toEqual(["n".repeat(43)]);
    // Same machine id: the tunnel it has stays open.
    expect(state.opened).toEqual(["tunelo.5"]);
    online.stop();
  });

  test("a heartbeat sent with the secret just replaced is sent again with the new one", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device] };
    const lines: string[] = [];
    const m = fakeMachine(config);
    const online = goOnline(m, 1234, (l) => lines.push(l));
    await settle();
    const beats = state.beats.length;
    // The registration replaces the secret while this beat is on its way.
    state.onBeat = () => {
      config.update((c) => {
        c.machineSecret = "n".repeat(43);
      });
      state.staleSecrets = ["o".repeat(43)];
    };
    expect(await m.trust.check(new Uint8Array(32).fill(5))).toBe("unknown");
    await settle();
    expect(state.beats.slice(beats).map((b) => b.secret)).toEqual(["o".repeat(43), "n".repeat(43)]);
    expect(lines.filter((l) => l.startsWith("heartbeat failed"))).toEqual([]);
    expect(m.applied.at(-1)).toEqual([device]);
    online.stop();
  });

  test("a machine registered again under another id moves its tunnel to that id", async () => {
    const config = new ConfigStore(dir);
    config.update((c) => {
      c.machineId = "5";
      c.machineSecret = "o".repeat(43);
    });
    state.reply = { revoked: false, minAgentVersion: "3.0.0", tunnelRefused: false, trustedDevices: [device] };
    state.registerFails = false;
    const online = goOnline(fakeMachine(config), 1234, () => undefined);
    await settle();
    state.signIn = "sign-in-2";
    online.registration.retryNow(true);
    await settle();
    await settle();
    expect(state.opened).toEqual(["tunelo.5", "tunelo.12"]);
    expect(state.beats.at(-1)?.secret).toBe("n".repeat(43));
    online.stop();
  });
});
