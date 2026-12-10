// The calls to Chat's machine API, against a local stand-in: registering
// proves the machine key with the challenge sent back as it came, the
// heartbeat reports the connected devices and reads the trusted ones (bad
// keys left out, int64 as strings), and logout's UnregisterMachine.
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type KeyPair, generateKeyPair, proveKeyPossession, toBase64Url } from "@achoo254/chat-remote-protocol";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

type Call = { method: string; auth: string; body: Record<string, unknown> };
const calls: Call[] = [];
let answer: (method: string, body: Record<string, unknown>) => { status: number; json: unknown } = () => ({ status: 200, json: {} });
let server: Server;
let serverKey: KeyPair;
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

async function read(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return JSON.parse(text) as Record<string, unknown>;
}

beforeAll(async () => {
  serverKey = await generateKeyPair();
  server = createServer((req, res) => {
    void read(req).then((body) => {
      const method = (req.url ?? "").split("/").at(-1) ?? "";
      calls.push({ method, auth: String(req.headers.authorization ?? ""), body });
      const a = answer(method, body);
      res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  process.env.TUNELO_CHAT_SERVER = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => {
  delete process.env.TUNELO_CHAT_SERVER;
  server.close();
});

const api = () => import("../src/machine-api.ts");

describe("machine API", () => {
  test("registers with a proof that it holds the machine key", async () => {
    const { registerMachine } = await api();
    const machine = await generateKeyPair();
    const nonce = new Uint8Array(32).fill(7);
    const challenge = { serverKey: b64(serverKey.publicKey), nonce: b64(nonce), expiresAt: "1900000000" };
    answer = (method) => (method === "GetMachineKeyChallenge" ? { status: 200, json: { challenge } } : { status: 200, json: { machineId: "12", machineSecret: "s".repeat(43) } });
    calls.length = 0;
    expect(await registerMachine("tok", machine, "3.0.0", "mac")).toEqual({ machineId: "12", machineSecret: "s".repeat(43) });
    expect(calls.map((c) => [c.method, c.auth])).toEqual([
      ["GetMachineKeyChallenge", "Bearer tok"],
      ["RegisterMachine", "Bearer tok"],
    ]);
    const reg = calls[1]?.body as { publicKey: string; name: string; agentVersion: string; proof: { challenge: unknown; mac: string } };
    expect(reg.publicKey).toBe(b64(machine.publicKey));
    expect([reg.name, reg.agentVersion]).toEqual(["mac", "3.0.0"]);
    expect(reg.proof.challenge).toEqual(challenge);
    // The server's side of the same Diffie-Hellman gives the same mac.
    expect(reg.proof.mac).toBe(b64(await proveKeyPossession(serverKey.privateKey, { serverKey: machine.publicKey, nonce })));
  });

  test("a malformed challenge or answer is an error, and no proof is sent", async () => {
    const { registerMachine, MachineApiError } = await api();
    answer = () => ({ status: 200, json: { challenge: { serverKey: "AAAA", nonce: "AAAA" } } });
    calls.length = 0;
    await expect(registerMachine("tok", await generateKeyPair(), "3.0.0")).rejects.toBeInstanceOf(MachineApiError);
    expect(calls.map((c) => c.method)).toEqual(["GetMachineKeyChallenge"]);
    answer = () => ({ status: 403, json: { code: "permission_denied", message: "bad_key_proof: the proof does not check" } });
    const err = await registerMachine("tok", await generateKeyPair(), "3.0.0").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MachineApiError);
    expect((err as InstanceType<typeof MachineApiError>).reason).toBe("bad_key_proof");
  });

  test("the heartbeat sends the connected keys and reads the trusted devices", async () => {
    const { heartbeat } = await api();
    const good = new Uint8Array(32).fill(4);
    answer = () => ({
      status: 200,
      json: {
        minAgentVersion: "3.0.0",
        trustedDevices: [
          { publicKey: b64(good), name: "phone", platform: "ios", createdAt: "1731400000" },
          { publicKey: b64(new Uint8Array(31)), name: "short" },
          { name: "no key" },
        ],
      },
    });
    calls.length = 0;
    const r = await heartbeat("secret", { tunnelUrl: "wss://x", agentVersion: "3.0.0", connectedDeviceKeys: Array.from({ length: 60 }, () => good) });
    expect(r).toEqual({
      revoked: false,
      minAgentVersion: "3.0.0",
      tunnelRefused: false,
      trustedDevices: [{ key: toBase64Url(good), name: "phone", platform: "ios", createdAt: 1_731_400_000_000 }],
      inboxTriage: false,
      inboxTriageSince: 0,
      siblingMachines: [],
    });
    expect(calls[0]?.auth).toBe("Bearer secret");
    expect((calls[0]?.body.connectedDeviceKeys as string[]).length).toBe(50);
  });

  test("the heartbeat says which user tunelo runs as, and reads the account's other machines", async () => {
    const { heartbeat, notifyMachineKeyChanged } = await api();
    const key = new Uint8Array(32).fill(6);
    answer = () => ({
      status: 200,
      json: {
        siblingMachines: [
          { id: "12", name: "PC", os: "win32", publicKey: b64(key), tunnelUrl: "wss://m-1.tunnel.example", serviceUser: "dat" },
          { id: 13, name: "number id", publicKey: b64(key) },
          { id: "0", name: "no id", publicKey: b64(key) },
          { id: "14", name: "short key", publicKey: b64(new Uint8Array(31)) },
        ],
      },
    });
    calls.length = 0;
    const r = await heartbeat("secret", { tunnelUrl: "", agentVersion: "3.95.0", connectedDeviceKeys: [], serviceUser: "hoandat" });
    expect(calls[0]?.body.serviceUser).toBe("hoandat");
    expect(r.siblingMachines).toEqual([
      { id: "12", name: "PC", os: "win32", key: toBase64Url(key), tunnelUrl: "wss://m-1.tunnel.example", serviceUser: "dat" },
      { id: "13", name: "number id", os: "", key: toBase64Url(key), tunnelUrl: "", serviceUser: "" },
    ]);
    answer = () => ({ status: 200, json: {} });
    calls.length = 0;
    await notifyMachineKeyChanged("secret", "12");
    expect(calls).toEqual([
      { method: "NotifyNeedsInput", auth: "Bearer secret", body: { kind: "NEEDS_INPUT_KIND_MACHINE_KEY_CHANGED", pendingCount: 1, sessionId: "", peerMachineId: "12" } },
    ]);
  });

  test("a needs-you push names the waiting thread's AI, never its content", async () => {
    const { notifyNeedsInput } = await api();
    answer = () => ({ status: 200, json: {} });
    calls.length = 0;
    await notifyNeedsInput("secret", { kind: "question", pendingCount: 2, sessionId: "t_1", providerId: "antigravity" });
    expect(calls).toEqual([
      { method: "NotifyNeedsInput", auth: "Bearer secret", body: { kind: "NEEDS_INPUT_KIND_QUESTION", pendingCount: 2, sessionId: "t_1", providerId: "antigravity" } },
    ]);
  });

  test("unregisters with the machine secret", async () => {
    const { unregisterMachine } = await api();
    answer = () => ({ status: 200, json: {} });
    calls.length = 0;
    await unregisterMachine("secret");
    expect(calls).toEqual([{ method: "UnregisterMachine", auth: "Bearer secret", body: {} }]);
  });

  test("lists the alerts waiting for a level and sends one back", async () => {
    const { listAlertsToTriage, submitAlertTriage } = await api();
    answer = (method) =>
      method === "ListAlertsToTriage"
        ? {
            status: 200,
            json: { alerts: [{ id: "7", name: "AppSlow", severity: "warning", summary: "chậm", count: 2 }, { id: "x" }, "bad"] },
          }
        : { status: 200, json: { applied: true } };
    calls.length = 0;
    expect(await listAlertsToTriage("secret")).toEqual([{ id: 7, name: "AppSlow", severity: "warning", summary: "chậm", host: "", app: "", count: 2 }]);
    expect(await submitAlertTriage("secret", { id: 7, level: "watch", probability: 0.8 })).toBe(true);
    expect(calls.map((c) => [c.method, c.auth, c.body])).toEqual([
      ["ListAlertsToTriage", "Bearer secret", {}],
      ["SubmitAlertTriage", "Bearer secret", { id: 7, level: "ALERT_LEVEL_WATCH", probability: 0.8 }],
    ]);
    answer = () => ({ status: 403, json: { code: "permission_denied", message: "not_operator: no" } });
    await expect(listAlertsToTriage("secret")).rejects.toMatchObject({ code: "permission_denied", reason: "not_operator" });
  });

  test("posts a report into the operators' group with the machine secret", async () => {
    const { postOpsReport } = await api();
    answer = () => ({ status: 200, json: { posted: true } });
    calls.length = 0;
    expect(await postOpsReport("secret", { kind: "quota", text: "Hạn mức", key: "0123456789abcdef:7d:1800000000", chosen: false })).toBe(true);
    expect(calls.map((c) => [c.method, c.auth, c.body])).toEqual([
      ["PostOpsReport", "Bearer secret", { kind: "OPS_REPORT_KIND_QUOTA", text: "Hạn mức", key: "0123456789abcdef:7d:1800000000", chosen: false }],
    ]);
    // Not posted (the same key went out already): the answer omits the field.
    answer = () => ({ status: 200, json: {} });
    expect(await postOpsReport("secret", { kind: "daily", text: "x", key: "2026-11-29", chosen: true })).toBe(false);
  });

  test("reads whether the machine sorts the inbox, and sends a chat's level with the machine secret", async () => {
    const { heartbeat, setChatInboxLevel } = await api();
    // protojson writes the int64 switch time (Unix seconds) as a string.
    answer = (method) => (method === "Heartbeat" ? { status: 200, json: { minAgentVersion: "3.3.0", inboxTriage: true, inboxTriageSince: "1795000000" } } : { status: 200, json: { applied: true } });
    calls.length = 0;
    expect(await heartbeat("secret", { tunnelUrl: "", agentVersion: "3.39.0", connectedDeviceKeys: [] })).toMatchObject({ inboxTriage: true, inboxTriageSince: 1_795_000_000_000 });
    expect(await setChatInboxLevel("secret", { chatId: 5, level: "later", probability: 1.4 })).toBe(true);
    expect(calls.at(-1)).toEqual({ method: "SetChatInboxLevel", auth: "Bearer secret", body: { chatId: 5, level: "INBOX_LEVEL_LATER", probability: 1 } });
    answer = () => ({ status: 403, json: { code: "permission_denied", message: "chat_hidden_from_ai: never level it" } });
    await expect(setChatInboxLevel("secret", { chatId: 5, level: "now", probability: 0.9 })).rejects.toMatchObject({ code: "permission_denied", reason: "chat_hidden_from_ai" });
  });
});
