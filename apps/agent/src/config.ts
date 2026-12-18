// Machine config, owned by the running service: the account's trusted
// devices as Chat last listed them (and when), limits, MCP servers, pinned
// folders. Written atomically and durably (temp file flushed to disk, then
// renamed) with mode 0600; CLI commands go through the control socket so only
// the service writes it.
import type { StoredChatAccess } from "./chat-access/access-store.ts";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { toBase64Url } from "@achoo254/chat-remote-protocol";
import { writePrivateFile } from "@tunelo/client";
import type { ProjectRecord } from "./projects/projects.ts";
import type { OpsReportsState } from "./usage/ops-reports.ts";

/** A device key of the owner's account that Chat lists for this machine (base64url key, Unix ms). */
export type TrustedDevice = { key: string; name: string; platform: string; createdAt: number };

/**
 * The owner's live device keys as the last heartbeat returned them, and when
 * (Unix ms; 0 = never). `revoked` keeps the keys that were listed once and
 * dropped since (newest last, bounded), so a revoked device hears REVOKED and
 * the terminal process refuses it.
 */
export type TrustedDevices = { list: TrustedDevice[]; syncedAt: number; revoked?: string[] };

/**
 * Another live machine of the owner's account, as the last heartbeat listed
 * it (ADR 0048): its id, name, OS, key (base64url), tunnel address and the
 * user tunelo runs as there.
 */
export type SiblingMachine = { id: string; name: string; os: string; key: string; tunnelUrl: string; serviceUser: string };

/**
 * The other machines of the account from the last heartbeat. `revoked`
 * keeps the keys that were listed once and dropped since (newest last,
 * bounded): their handshakes hear REVOKED. The list's age is the device
 * list's (one heartbeat brings both).
 */
export type SiblingMachines = { list: SiblingMachine[]; revoked?: string[] };

/** How long the stored list may stand in for Chat: older than this, new handshakes are refused. */
export const TRUST_MAX_AGE_MS = 24 * 60 * 60_000;
/** Revoked keys kept for REVOKED answers and the terminal process. */
const MAX_REVOKED_KEPT = 500;

export type AgentConfig = {
  machineName: string;
  maxSessions: number;
  idleMinutes: number;
  mcpServers: Record<string, unknown>;
  pinnedDirs: string[];
  /** Folders whose own .claude settings may load (set on the machine: tunelo trust). */
  trustedDirs: string[];
  /** The devices the machine accepts (heartbeat's trusted_devices). */
  trustedDevices?: TrustedDevices;
  /** The other machines of the account (heartbeat's sibling_machines). */
  siblingMachines?: SiblingMachines;
  /**
   * The key this machine last saw for each other machine it opened a link
   * to (machine id → base64url key). A different key is refused until
   * `tunelo machines trust` takes it (ADR 0048).
   */
  machineKeyPins?: Record<string, string>;
  machineId?: string;
  machineSecret?: string;
  /**
   * The sign-in (identity/session.ts generation) the machine last registered
   * with: Chat holds that sign-in's grant, revoked when the machine is
   * removed on the web. A new sign-in registers the machine again.
   */
  machineSignIn?: string;
  /** The owner removed the machine on the web: it is not added again until a new `tunelo login`. */
  machineRemoved?: boolean;
  /**
   * The machine tunnel's subdomain, kept by tunelo before 2.0.14. No longer
   * read or written: the relay derives the name from the account and the
   * machine id (online.ts).
   */
  subdomain?: string;
  serverUrl?: string;
  port?: number;
  /**
   * The machine is linked to Localman for this account and tunnel device
   * (localman/self-link.ts). No token: Localman keeps it.
   */
  localman?: { sub: string; deviceId: string; linkedAt: number };
  /**
   * Claude sessions tunelo opens get tunelo's own MCP (`tunelo mcp`: tunnel,
   * Chat and Localman tools). Unset is on.
   */
  sessionMcp?: boolean;
  /** Automatic Advisor for every session of this machine (AdvisorSetAuto); unset is off. */
  advisorAuto?: boolean;
  /** The MCP tool groups served on this machine (mcp/groups.ts); unset is all of them. */
  mcpGroups?: ("tunnel" | "chat" | "localman" | "kb" | "hanhtrinh")[];
  /**
   * What `tunelo login` asks Hành Trình for on this machine and whether its
   * tools are served (`tunelo config hanhtrinh`): off, on (read and write) or
   * money (also income and salary). Unset is off.
   */
  hanhtrinhAccess?: HanhtrinhAccess;
  /** The user's projects on this machine (projects/projects.ts), in their order. */
  projects?: ProjectRecord[];
  /** The usage rules switched on or off by the user (usage/rules.ts), by rule code; unset rules keep their default. */
  usageRules?: Record<string, boolean>;
  /** What the AI sessions of Chat conversations may do on this machine (chat-access/access-store.ts); unset is the asking default. */
  chatAccess?: StoredChatAccess;
  /** The reports into the chat's operators' group (usage/ops-reports.ts). */
  opsReports?: OpsReportsState;
  /**
   * macOS: what macOS answered when tunelo asked for a protected folder
   * (safety/mac-folders.ts), by the folder's path. Unset: never asked.
   */
  macFolders?: Record<string, "granted" | "denied">;
  /** Observatory (observatory/observatory-service.ts). */
  observatory?: ObservatoryConfig;
  /** The AI memory sync with the Knowledge Base (memory-sync/memory-sync-service.ts). */
  memorySync?: MemorySyncConfig;
  /** The AI kit (ai-kit/ai-kit-round.ts, ADR 0050). */
  aiKit?: AiKitConfig;
  /** The session distiller (kb/session-distill-service.ts): false turns it off on this machine; unset is on. */
  kbDistill?: boolean;
  /** The weekly Knowledge Base curator (kb/kb-curator.ts): false turns it off on this machine; unset is on. It also needs kbDistill. */
  kbCurate?: boolean;
};

/** Read as untrusted (the file can be edited by hand): a value of the wrong type is the default. */
export type MemorySyncConfig = {
  /** Unset is on while the Knowledge Base tools are served on the machine. */
  enabled?: boolean;
  /** The machine's name for its own memory topics; unset is the host name. */
  machine?: string;
  /** The machine's AI tidies the memory while it holds the lease; unset is on. */
  consolidate?: boolean;
};

/** Read as untrusted (the file can be edited by hand). */
export type AiKitConfig = {
  /**
   * The owner's marketplace repository on GitHub ("owner/name"). Set: the
   * machine installs the owner's plugins from it each round and, unless
   * `publish` is false, also pushes the approved plugin versions into it with
   * its own gh/git sign-in. Unset: the machine checks proposals and reports
   * what it runs, nothing more.
   */
  marketplace?: string;
  /** false: install from the marketplace without publishing into it; unset is true (the key's first meaning). */
  publish?: boolean;
  /**
   * true: once a plugin is installed and enabled, an older skill folder of the
   * same name is moved aside (never deleted) under tunelo's data. Unset is off:
   * the owner turns it on per machine.
   */
  replaceSkills?: boolean;
};

export interface AiKitSettings {
  marketplace: string | undefined;
  /** The machine publishes into the marketplace (only with one). */
  publish: boolean;
  replaceSkills: boolean;
}

/** The AI kit's settings: the marketplace repository when it is a string at all (ai-kit-publish.ts checks its shape). */
export function aiKitOf(config: Pick<AgentConfig, "aiKit">): AiKitSettings {
  const raw: unknown = config.aiKit;
  const c = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const marketplace = typeof c.marketplace === "string" && c.marketplace.trim() !== "" ? c.marketplace.trim() : undefined;
  return { marketplace, publish: marketplace !== undefined && c.publish !== false, replaceSkills: c.replaceSkills === true };
}

/** The memory sync's settings as the service reads them. */
/** Whether the session distiller runs on this machine (read as untrusted: anything but false is on). */
export function kbDistillOn(config: Pick<AgentConfig, "kbDistill">): boolean {
  return config.kbDistill !== false;
}

/** Whether the weekly curator runs on this machine: the distiller's switch and its own (anything but false is on). */
export function kbCurateOn(config: Pick<AgentConfig, "kbDistill" | "kbCurate">): boolean {
  return kbDistillOn(config) && config.kbCurate !== false;
}

export function memorySyncOf(config: Pick<AgentConfig, "memorySync">): { enabled: boolean; machine: string | undefined; consolidate: boolean } {
  const raw: unknown = config.memorySync;
  const c = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    enabled: c.enabled !== false,
    machine: typeof c.machine === "string" && c.machine.trim() !== "" ? c.machine : undefined,
    consolidate: c.consolidate !== false,
  };
}

/** The levels of Hành Trình access on a machine (AgentConfig.hanhtrinhAccess): on reaches everything of the app. */
export const HANHTRINH_ACCESS_LEVELS = ["off", "on"] as const;
export type HanhtrinhAccess = (typeof HANHTRINH_ACCESS_LEVELS)[number];

/**
 * The machine's Hành Trình access: config.json is read as untrusted, so anything but a known level is off.
 * `money` and `intel`, levels an older config.json may still hold, read as `on`; only `off` and `on` exist now.
 */
export function hanhtrinhAccessOf(config: Pick<AgentConfig, "hanhtrinhAccess">): HanhtrinhAccess {
  const level: unknown = config.hanhtrinhAccess;
  return level === "on" || level === "money" || level === "intel" ? "on" : "off";
}

export type ObservatoryConfig = {
  /** The master switch; unset is on. */
  enabled?: boolean;
  /** The OTLP receiver's port, picked once (observatory/receiver/receiver-port.ts) and kept. */
  otlpPort?: number;
  /**
   * Project keys whose content is not stored. The source of truth: the
   * store's content_settings and the hooks' state.json are copies made from
   * it, again after a wipe.
   */
  contentOff?: string[];
  /** The bottleneck rules (observatory/bottlenecks/bottleneck-thresholds.ts): their switch and thresholds. */
  thresholds?: ObservatoryThresholdsConfig;
  /** Following GitHub Actions after a session's push (observatory/ci/ci-watcher.ts). */
  ci?: ObservatoryCiConfig;
};

/** The CI watcher's switch. Read as untrusted: anything but `false` is on. */
export type ObservatoryCiConfig = {
  /** The watcher runs; unset is on. */
  enabled?: boolean;
};

/**
 * The bottleneck rules' switch and the thresholds that differ from their
 * defaults. Read as untrusted (the file can be edited by hand): a value of the
 * wrong type is logged and the default used.
 */
export type ObservatoryThresholdsConfig = {
  /** The rules run; unset is on. */
  enabled?: boolean;
  /** By rule name: its parameters (`values`), and per subkey (a tool key, a model, a server…) under `subkeys`. */
  rules?: Record<string, ThresholdOverrides>;
};

export type ThresholdOverrides = { values?: Record<string, unknown>; subkeys?: Record<string, Record<string, unknown>> };

/** %APPDATA%\<name> on Windows, ~/.config/<name> elsewhere. */
function platformDir(name: string): string {
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), name);
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), name);
}

/** The default config folder of tunelo, when no variable points elsewhere. */
export function defaultConfigDir(): string {
  return platformDir("tunelo");
}

/** Where tunelo keeps its config: TUNELO_HOME, else the default. */
export function configDir(): string {
  return process.env.TUNELO_HOME || defaultConfigDir();
}

const DEFAULTS: AgentConfig = {
  machineName: "",
  maxSessions: 50,
  idleMinutes: 5,
  mcpServers: {},
  pinnedDirs: [],
  trustedDirs: [],
};

const OLD_DEFAULT_MAX_SESSIONS = 3;
const LEGACY_FIELDS = ["devices", "revoked", "totpSecret", "install", "claimed"];

export class ConfigStore {
  readonly file: string;
  private data: AgentConfig;

  constructor(readonly dir = configDir()) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "config.json");
    const stored = readStoredConfig(this.file);
    // Fields of the pairing era (2.x): never read again, dropped at the next write.
    const kept = Object.fromEntries(Object.entries(stored).filter(([field]) => !LEGACY_FIELDS.includes(field)));
    this.data = { ...DEFAULTS, ...(kept as Partial<AgentConfig>) };
    // 3 was the old default and update() wrote it back into every config.json:
    // lift it to the new default so existing machines get the higher limit.
    if (this.data.maxSessions === OLD_DEFAULT_MAX_SESSIONS) this.data.maxSessions = DEFAULTS.maxSessions;
  }

  get(): Readonly<AgentConfig> {
    return this.data;
  }

  update(change: (c: AgentConfig) => void): void {
    const next = structuredClone(this.data);
    change(next);
    // The temp file is flushed before the rename: without it, a power loss
    // right after a write can leave config.json at its full size but all zero
    // bytes, and every command then failed to start.
    writePrivateFile(this.file, JSON.stringify(next, null, 2));
    this.data = next;
  }

  /** What the machine knows of a device key from the stored list (its age aside: see trustStale). */
  deviceStatus(key: Uint8Array | string): "trusted" | "revoked" | "unknown" {
    const k = typeof key === "string" ? key : toBase64Url(key);
    const t = this.data.trustedDevices;
    if (t?.list.some((d) => d.key === k)) return "trusted";
    return t?.revoked?.includes(k) ? "revoked" : "unknown";
  }

  /** What the machine knows of another machine's key: listed now, listed once and dropped since, or never. */
  machineStatus(key: Uint8Array | string): "sibling" | "revoked" | "unknown" {
    const k = typeof key === "string" ? key : toBase64Url(key);
    const t = this.data.siblingMachines;
    if (t?.list.some((m) => m.key === k)) return "sibling";
    return t?.revoked?.includes(k) ? "revoked" : "unknown";
  }

  /** The other machines of the account as the last heartbeat listed them, oldest first. */
  siblingMachines(): SiblingMachine[] {
    return [...(this.data.siblingMachines?.list ?? [])];
  }

  /** The listed machine with this key; undefined for any other key. */
  siblingByKey(key: Uint8Array | string): SiblingMachine | undefined {
    const k = typeof key === "string" ? key : toBase64Url(key);
    return this.data.siblingMachines?.list.find((m) => m.key === k);
  }

  /**
   * Stores the machines Chat just listed; answers which keys are new and
   * which were dropped (those join `revoked`). Names come from other
   * machines: control characters are taken out.
   */
  syncSiblingMachines(list: readonly SiblingMachine[]): { added: SiblingMachine[]; removed: SiblingMachine[] } {
    const clean = new Map<string, SiblingMachine>();
    for (const m of list) {
      if (clean.has(m.key)) continue;
      clean.set(m.key, {
        id: m.id,
        name: printable(m.name, 64) || "machine",
        os: printable(m.os, 16),
        key: m.key,
        tunnelUrl: m.tunnelUrl,
        serviceUser: printable(m.serviceUser, 64),
      });
    }
    const before = this.data.siblingMachines?.list ?? [];
    const added = [...clean.values()].filter((m) => !before.some((b) => b.key === m.key));
    const removed = before.filter((b) => !clean.has(b.key));
    // Most beats bring the same list: the config is written only when it changed.
    if (JSON.stringify(before) !== JSON.stringify([...clean.values()])) {
      this.update((c) => {
        const keep = (c.siblingMachines?.revoked ?? []).filter((k) => !clean.has(k));
        for (const m of removed) if (!keep.includes(m.key)) keep.push(m.key);
        c.siblingMachines = { list: [...clean.values()], revoked: keep.slice(-MAX_REVOKED_KEPT) };
        // A removed machine never comes back under its id (ADR 0013): its pin goes.
        const gone = new Set(removed.filter((m) => ![...clean.values()].some((o) => o.id === m.id)).map((m) => m.id));
        c.machineKeyPins = Object.fromEntries(Object.entries(c.machineKeyPins ?? {}).filter(([id]) => !gone.has(id)));
      });
    }
    return { added, removed };
  }

  /** The listed machine named target (any case) or with that id; undefined when none is. */
  findSibling(target: string): SiblingMachine | undefined {
    const list = this.data.siblingMachines?.list ?? [];
    const t = target.trim();
    return list.find((m) => m.id === t) ?? list.find((m) => m.name.toLowerCase() === t.toLowerCase());
  }

  /** Whether m's listed key is new to this machine, the one it saw before, or another one. */
  machineKeyState(m: SiblingMachine): "new" | "known" | "changed" {
    const pin = this.data.machineKeyPins?.[m.id];
    if (pin === undefined) return "new";
    return pin === m.key ? "known" : "changed";
  }

  /** The key last seen for machine id (base64url); undefined before the first link. */
  machineKeyPin(id: string): string | undefined {
    return this.data.machineKeyPins?.[id];
  }

  /** Remembers key as the one machine id holds. */
  pinMachineKey(id: string, key: string): void {
    if (this.data.machineKeyPins?.[id] === key) return;
    this.update((c) => {
      c.machineKeyPins = { ...c.machineKeyPins, [id]: key };
    });
  }

  /** The name the account gave a trusted device; undefined for any other key. */
  deviceName(key: Uint8Array | string): string | undefined {
    const k = typeof key === "string" ? key : toBase64Url(key);
    return this.data.trustedDevices?.list.find((d) => d.key === k)?.name;
  }

  /** Keys listed once and dropped since. */
  revokedKeys(): string[] {
    return [...(this.data.trustedDevices?.revoked ?? [])];
  }

  /** True when the list was never synced or is older than TRUST_MAX_AGE_MS. */
  trustStale(now = Date.now()): boolean {
    const at = this.data.trustedDevices?.syncedAt ?? 0;
    return at <= 0 || now - at > TRUST_MAX_AGE_MS;
  }

  /**
   * Stores the list Chat just returned and when; answers which keys are new
   * and which were dropped (those join `revoked`). Names and platforms come
   * from other devices: control characters are taken out.
   */
  syncTrustedDevices(list: readonly TrustedDevice[], now = Date.now()): { added: TrustedDevice[]; removed: TrustedDevice[] } {
    const clean = new Map<string, TrustedDevice>();
    for (const d of list) {
      if (!clean.has(d.key)) clean.set(d.key, { key: d.key, name: printable(d.name, 64) || "device", platform: printable(d.platform, 32), createdAt: d.createdAt });
    }
    const before = this.data.trustedDevices?.list ?? [];
    const added = [...clean.values()].filter((d) => !before.some((b) => b.key === d.key));
    const removed = before.filter((b) => !clean.has(b.key));
    this.update((c) => {
      const keep = (c.trustedDevices?.revoked ?? []).filter((k) => !clean.has(k));
      for (const d of removed) if (!keep.includes(d.key)) keep.push(d.key);
      c.trustedDevices = { list: [...clean.values()], syncedAt: now, revoked: keep.slice(-MAX_REVOKED_KEPT) };
    });
    return { added, removed };
  }

  /** True when dir is a trusted folder or inside one. */
  isTrusted(dir: string): boolean {
    const norm = (p: string) => {
      const r = resolve(p);
      return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
    };
    const d = norm(dir);
    return this.data.trustedDirs.some((t) => d === norm(t) || d.startsWith(norm(t) + sep));
  }

  setTrusted(dir: string, trusted: boolean): string {
    const full = resolve(dir);
    this.update((c) => {
      c.trustedDirs = c.trustedDirs.filter((t) => resolve(t) !== full);
      if (trusted) c.trustedDirs.push(full);
    });
    return full;
  }
}

/**
 * The stored fields, or none when the file is missing. A file that is not a
 * JSON object (cut short or zeroed by a crash) is renamed aside to
 * `config.json.corrupt-<ms>` so the agent starts on defaults instead of every
 * command failing; the trusted devices come back at the next heartbeat.
 */
function readStoredConfig(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Falls through to the quarantine below.
  }
  const aside = `${file}.corrupt-${Date.now()}`;
  renameSync(file, aside);
  console.error(`tunelo: ${file} was unreadable; moved it to ${aside} and started from defaults`);
  return {};
}

/** Text from elsewhere with control characters taken out, trimmed to `max` characters. */
function printable(text: string, max: number): string {
  return [...text]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 32 && (code < 127 || code > 159);
    })
    .join("")
    .trim()
    .slice(0, max);
}

/** Short id of a device key, for logs and the consent log. */
export function deviceLabel(key: Uint8Array | string, name?: string): string {
  const k = typeof key === "string" ? key : toBase64Url(key);
  return name ? `${name} (${k.slice(0, 8)})` : k.slice(0, 8);
}
