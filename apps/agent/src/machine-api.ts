// The calls the agent makes to the chat server (Connect, JSON): register the
// machine with an access token of the owner's account (Chat's resource,
// machines:write) and a proof that it holds its key, then, with the machine
// secret, heartbeat with the tunnel address (the answer lists the owner's
// trusted devices), ask for a content-free "needs you" or "usage hint" push,
// level the waiting alerts of the operators' group (alert-triage.ts), post
// usage digests and plan usage warnings there (usage/ops-reports.ts), send
// the levels Jev gave the owner's Telegram and Zalo chats
// (chat-inbox/inbox-triage.ts), and remove the machine from the account
// (`tunelo logout`).
import { arch, hostname, platform } from "node:os";
import { type KeyPair, proveKeyPossession, toBase64Url } from "@achoo254/chat-remote-protocol";
import type { SiblingMachine, TrustedDevice } from "./config.ts";

export const CHAT_SERVER = process.env.TUNELO_CHAT_SERVER ?? "https://chat.hoandat.com";
const BASE = "/machine-api/app.v1.MachineAgentService/";
const KEY_LENGTH = 32;

export class MachineApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MachineApiError";
  }

  /** The server's reason, the word before ":" of its message (`chat_account_missing`…). */
  get reason(): string {
    return /^([a-z_]+):/.exec(this.message)?.[1] ?? "";
  }
}

/** One call of MachineAgentService (Connect, JSON); a refusal as MachineApiError. */
export async function call<T>(method: string, body: unknown, bearer?: string): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json", "connect-protocol-version": "1" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(new URL(BASE + method, CHAT_SERVER), { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    // A proxy's HTML error page: keep the HTTP status.
  }
  if (!res.ok) throw new MachineApiError(String(json.code ?? res.status), String(json.message ?? res.statusText));
  return json as T;
}

/** Proto bytes go as standard base64 in Connect JSON. */
export function toStd64(b: Uint8Array): string {
  return Buffer.from(b).toString("base64");
}

/** Standard (or URL-safe) base64 of proto bytes; undefined when it is not a string of base64. */
export function fromStd64(text: unknown): Uint8Array | undefined {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) return undefined;
  return new Uint8Array(Buffer.from(text, "base64"));
}

/** A JSON int64: protojson writes it as a string, some encoders as a number. */
function int64(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

const malformed = (what: string) => new MachineApiError("invalid_response", `invalid_response: the chat server sent ${what}`);

/**
 * Adds this machine to the account of `accessToken` (Chat's resource,
 * machines:write), proving it holds `key` (GetMachineKeyChallenge, then
 * RegisterMachine). The account's live row with the same key is taken back
 * with a new secret.
 */
export async function registerMachine(accessToken: string, key: KeyPair, agentVersion: string, name = hostname()): Promise<{ machineId: string; machineSecret: string }> {
  const { challenge } = await call<{ challenge?: unknown }>("GetMachineKeyChallenge", {}, accessToken);
  const raw = typeof challenge === "object" && challenge !== null ? (challenge as Record<string, unknown>) : {};
  const serverKey = fromStd64(raw.serverKey);
  const nonce = fromStd64(raw.nonce);
  if (serverKey?.length !== KEY_LENGTH || nonce?.length !== KEY_LENGTH) throw malformed("a malformed key challenge");
  const mac = await proveKeyPossession(key.privateKey, { serverKey, nonce });
  const reg = await call<{ machineId?: unknown; machineSecret?: unknown }>(
    "RegisterMachine",
    {
      name: name.slice(0, 64) || "tunelo",
      os: platform(),
      arch: arch(),
      agentVersion,
      publicKey: toStd64(key.publicKey),
      // The challenge goes back exactly as it came.
      proof: { challenge: raw, mac: toStd64(mac) },
    },
    accessToken,
  );
  if (typeof reg.machineId !== "string" || !reg.machineId || typeof reg.machineSecret !== "string" || !reg.machineSecret) {
    throw malformed("no machine id or secret");
  }
  return { machineId: reg.machineId, machineSecret: reg.machineSecret };
}

export type HeartbeatReply = {
  revoked: boolean;
  minAgentVersion: string;
  tunnelRefused: boolean;
  /** The owner's live device keys (base64url keys, Unix ms); keys that are not 32 bytes are left out. */
  trustedDevices: TrustedDevice[];
  /** This machine sorts the owner's inbox: the owner keeps "Xếp hộp thư bằng AI" on and picked this machine for it (an older server never says so). */
  inboxTriage: boolean;
  /** When the owner turned "Xếp hộp thư bằng AI" on, Unix ms (whole seconds); 0 while it is off, or when the server does not say. */
  inboxTriageSince: number;
  /** The account's other live machines (ADR 0048); empty from a server that does not list them. Keys that are not 32 bytes are left out. */
  siblingMachines: SiblingMachine[];
};

function siblingMachinesOf(value: unknown): SiblingMachine[] {
  if (!Array.isArray(value)) return [];
  const out: SiblingMachine[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const m = item as Record<string, unknown>;
    const key = fromStd64(m.publicKey);
    // The id stays the decimal text protojson gives (an int64 may pass 2^53).
    const id = typeof m.id === "string" && /^[1-9][0-9]{0,18}$/.test(m.id) ? m.id : typeof m.id === "number" && Number.isSafeInteger(m.id) && m.id > 0 ? String(m.id) : "";
    if (key?.length !== KEY_LENGTH || !id) continue;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    out.push({ id: String(id), name: str(m.name), os: str(m.os), key: toBase64Url(key), tunnelUrl: str(m.tunnelUrl), serviceUser: str(m.serviceUser) });
  }
  return out;
}

function trustedDevicesOf(value: unknown): TrustedDevice[] {
  if (!Array.isArray(value)) return [];
  const out: TrustedDevice[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const d = item as Record<string, unknown>;
    const key = fromStd64(d.publicKey);
    if (key?.length !== KEY_LENGTH) continue;
    out.push({
      key: toBase64Url(key),
      name: typeof d.name === "string" ? d.name : "",
      platform: typeof d.platform === "string" ? d.platform : "",
      createdAt: int64(d.createdAt) * 1000,
    });
  }
  return out;
}

/** At most this many connected device keys go in one heartbeat. */
export const MAX_CONNECTED_KEYS = 50;

export async function heartbeat(
  secret: string,
  body: { tunnelUrl: string; agentVersion: string; connectedDeviceKeys: Uint8Array[]; workCredentials?: boolean; serviceUser?: string },
): Promise<HeartbeatReply> {
  const r = await call<Record<string, unknown>>(
    "Heartbeat",
    {
      tunnelUrl: body.tunnelUrl,
      agentVersion: body.agentVersion,
      connectedDeviceKeys: body.connectedDeviceKeys.slice(0, MAX_CONNECTED_KEYS).map(toStd64),
      // The machine can run reply analyses (a Claude account is signed in); older webs list machines by it.
      workCredentials: body.workCredentials === true,
      // Other machines of the account log in as this user over `ssh <machine>.tunelo` (ADR 0048).
      serviceUser: body.serviceUser ?? "",
    },
    secret,
  );
  return {
    revoked: r.revoked === true,
    minAgentVersion: typeof r.minAgentVersion === "string" ? r.minAgentVersion : "",
    tunnelRefused: r.tunnelRefused === true,
    trustedDevices: trustedDevicesOf(r.trustedDevices),
    inboxTriage: r.inboxTriage === true,
    inboxTriageSince: Math.max(0, Math.trunc(int64(r.inboxTriageSince))) * 1000,
    siblingMachines: siblingMachinesOf(r.siblingMachines),
  };
}

/** Removes this machine from its owner's account (also fine when it is already removed). */
export function unregisterMachine(secret: string) {
  return call<Record<string, never>>("UnregisterMachine", {}, secret);
}

/** `providerId`: the waiting thread's AI, so the push names it (the server words it from its own list). */
export function notifyNeedsInput(secret: string, body: { kind: "approval" | "question"; pendingCount: number; sessionId: string; providerId: string }) {
  return call<Record<string, never>>(
    "NotifyNeedsInput",
    {
      kind: body.kind === "question" ? "NEEDS_INPUT_KIND_QUESTION" : "NEEDS_INPUT_KIND_APPROVAL",
      pendingCount: Math.min(1000, Math.max(1, body.pendingCount)),
      sessionId: body.sessionId,
      providerId: body.providerId,
    },
    secret,
  );
}

/**
 * A content-free "Advisor answered" push to the account's devices
 * (NEEDS_INPUT_KIND_ADVISOR_ANSWER). A server without the kind answers
 * invalid_argument.
 */
export function notifyAdvisorAnswer(secret: string) {
  return call<Record<string, never>>("NotifyNeedsInput", { kind: "NEEDS_INPUT_KIND_ADVISOR_ANSWER", pendingCount: 1, sessionId: "" }, secret);
}

/**
 * A "machine key changed" push naming this machine and the machine peerId
 * of the account (NEEDS_INPUT_KIND_MACHINE_KEY_CHANGED, ADR 0048): this
 * machine refused to open a link to it. A server without the kind answers
 * invalid_argument.
 */
export function notifyMachineKeyChanged(secret: string, peerId: string) {
  return call<Record<string, never>>(
    "NotifyNeedsInput",
    { kind: "NEEDS_INPUT_KIND_MACHINE_KEY_CHANGED", pendingCount: 1, sessionId: "", peerMachineId: peerId },
    secret,
  );
}

/**
 * Asks for a push that the account's machine peerId opened SSH into this one
 * (ADR 0048), count times since the last such push. Names the two machines
 * only; one per pair replaces the previous on devices.
 */
export function notifyMachineSsh(secret: string, peerId: string, count: number) {
  return call<Record<string, never>>(
    "NotifyNeedsInput",
    { kind: "NEEDS_INPUT_KIND_MACHINE_SSH", pendingCount: Math.min(Math.max(count, 1), 1000), sessionId: "", peerMachineId: peerId },
    secret,
  );
}

/**
 * Asks for a push that a session of the account's machine peerId sent a
 * message to this machine's session threadId, which waits for the owner;
 * `waiting` in all (ADR 0048). Never the text.
 */
export function notifySessionMessage(secret: string, peerId: string, threadId: string, waiting: number) {
  return call<Record<string, never>>(
    "NotifyNeedsInput",
    { kind: "NEEDS_INPUT_KIND_SESSION_MESSAGE", pendingCount: Math.min(Math.max(waiting, 1), 1000), sessionId: threadId, peerMachineId: peerId },
    secret,
  );
}

/**
 * Asks for a "usage hint" push to the account's devices: a running session
 * went past a usage rule. Content-free like the others: the call names no
 * session, rule or number (the details reach devices over the sealed link).
 * A server without the kind answers invalid_argument.
 */
export function notifyUsageHint(secret: string) {
  return call<Record<string, never>>("NotifyNeedsInput", { kind: "NEEDS_INPUT_KIND_USAGE_HINT", pendingCount: 1, sessionId: "" }, secret);
}

/** An alert of the operators' group waiting for a level: only what Jev reads. */
export type AlertToTriage = { id: number; name: string; severity: string; summary: string; host: string; app: string; count: number };

export type AlertLevel = "urgent" | "watch" | "minor";

const ALERT_LEVEL_WIRE: Readonly<Record<AlertLevel, string>> = {
  urgent: "ALERT_LEVEL_URGENT",
  watch: "ALERT_LEVEL_WATCH",
  minor: "ALERT_LEVEL_MINOR",
};

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The alerts of the operators' group waiting for a level, for a machine of
 * an operator. Another account's machine gets permission_denied
 * "not_operator"; a server without the call answers unimplemented.
 */
export async function listAlertsToTriage(secret: string): Promise<AlertToTriage[]> {
  const r = await call<{ alerts?: unknown }>("ListAlertsToTriage", {}, secret);
  if (!Array.isArray(r.alerts)) return [];
  const out: AlertToTriage[] = [];
  for (const item of r.alerts as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const a = item as Record<string, unknown>;
    const id = int64(a.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    out.push({ id, name: text(a.name), severity: text(a.severity), summary: text(a.summary), host: text(a.host), app: text(a.app), count: int64(a.count) });
  }
  return out;
}

/** Sends Jev's level of a waiting alert; false when the alert no longer waited. */
export async function submitAlertTriage(secret: string, body: { id: number; level: AlertLevel; probability: number }): Promise<boolean> {
  const r = await call<{ applied?: unknown }>(
    "SubmitAlertTriage",
    { id: body.id, level: ALERT_LEVEL_WIRE[body.level], probability: Math.min(1, Math.max(0, body.probability)) },
    secret,
  );
  return r.applied === true;
}

export type OpsReportKind = "daily" | "weekly" | "quota";

const OPS_REPORT_WIRE: Readonly<Record<OpsReportKind, string>> = {
  daily: "OPS_REPORT_KIND_DAILY",
  weekly: "OPS_REPORT_KIND_WEEKLY",
  quota: "OPS_REPORT_KIND_QUOTA",
};

/**
 * Posts a report into the operators' group (usage/ops-reports.ts); false
 * when the server did not post it (the same key went out already, or another
 * machine of the owner sends the digests). A machine of someone else than an
 * operator gets permission_denied "not_operator"; a server without the call
 * answers unimplemented.
 */
export async function postOpsReport(secret: string, body: { kind: OpsReportKind; text: string; key: string; chosen: boolean }): Promise<boolean> {
  const r = await call<{ posted?: unknown }>("PostOpsReport", { kind: OPS_REPORT_WIRE[body.kind], text: body.text, key: body.key, chosen: body.chosen }, secret);
  return r.posted === true;
}

export type ChatInboxLevel = "now" | "later" | "info";

const INBOX_LEVEL_WIRE: Readonly<Record<ChatInboxLevel, string>> = {
  now: "INBOX_LEVEL_NOW",
  later: "INBOX_LEVEL_LATER",
  info: "INBOX_LEVEL_INFO",
};

/**
 * Sends the level Jev gave a chat of the owner; false when the server kept
 * none (the owner read the chat meanwhile). Refused with
 * failed_precondition "inbox_triage_off" while the owner keeps the switch
 * off, permission_denied "not_inbox_machine" for another machine of the
 * owner, "chat_hidden_from_ai", "chat_not_bridged" or "chat_muted" for such
 * a chat; a server without the call answers unimplemented.
 */
export async function setChatInboxLevel(secret: string, body: { chatId: number; level: ChatInboxLevel; probability: number }): Promise<boolean> {
  const r = await call<{ applied?: unknown }>(
    "SetChatInboxLevel",
    { chatId: body.chatId, level: INBOX_LEVEL_WIRE[body.level], probability: Math.min(1, Math.max(0, body.probability)) },
    secret,
  );
  return r.applied === true;
}
