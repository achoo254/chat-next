// `tunelo arch-credentials` through the running service: the service checks
// the request, seals and saves in the same store, answers set/not set and
// fixed messages only; the command uses the service when it answers and
// seals by itself when it does not. The app password never shows in an
// answer, a printed line or a refusal.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ARCH_CREDENTIALS_FILE, ArchCredentialStore, CredentialError } from "../../src/arch-intel/connectors/arch-credentials.ts";
import { type CredentialsTerminal, chooseArchCredentials, runArchCredentials, serviceArchCredentials } from "../../src/commands/arch-credentials.ts";
import { ARCH_CREDENTIAL_ROUTES } from "../../src/commands/arch-credentials-routes.ts";
import { callControl, controlAnswers, serveControl } from "../../src/control-socket.ts";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { forgetSecrets, redactMessage } from "../../src/mcp/redact.ts";
import { TunnelService } from "../../src/tunnels/tunnel-service.ts";

const PASSWORD = "wxyz-qrst-uvab-cdef";
const HANDLE = "reader.example.com";

function term(opts: { interactive?: boolean; stdin?: string; answers?: string[] } = {}) {
	const out: string[] = [];
	const answers = [...(opts.answers ?? [])];
	const t: CredentialsTerminal = {
		interactive: opts.interactive ?? false,
		ask: async () => answers.shift() ?? "",
		askHidden: async () => answers.shift() ?? "",
		readStdin: async () => opts.stdin ?? "",
		print: (l) => out.push(l),
		printError: (l) => out.push(l),
	};
	return { t, out };
}

function route(path: string) {
	const r = ARCH_CREDENTIAL_ROUTES[path];
	if (!r) throw new Error(`no route ${path}`);
	return r;
}

/** The route's refusal, or "" when it answered. */
async function refusal(path: string, dir: string, input: unknown): Promise<string> {
	try {
		await route(path)({ dir }, input);
		return "";
	} catch (err) {
		expect(err).toBeInstanceOf(CredentialError);
		return (err as Error).message;
	}
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "arch-cred-svc-"));
	forgetSecrets();
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	forgetSecrets();
});

describe("arch-credentials control routes", () => {
	test("bad input is refused with a fixed message and nothing is saved", async () => {
		const bad: unknown[] = [
			undefined,
			"bluesky",
			{ name: "reddit", values: { handle: HANDLE, appPassword: PASSWORD } },
			{ name: "bluesky" },
			{ name: "bluesky", values: { handle: HANDLE } },
			{ name: "bluesky", values: { handle: HANDLE, appPassword: 12345678 } },
			{ name: "bluesky", values: { handle: HANDLE, appPassword: "x".repeat(5000) } },
		];
		for (const input of bad) {
			expect(await refusal("POST /arch-credentials/set", dir, input)).toBe(
				"the request does not hold a credential name and its values; nothing was changed",
			);
		}
		// The store's own checks refuse a short password, quoting the field, never the value.
		const short = await refusal("POST /arch-credentials/set", dir, { name: "bluesky", values: { handle: HANDLE, appPassword: "short" } });
		expect(short).toContain("app password is too short");
		expect(short).not.toContain("short\n");
		expect(await refusal("POST /arch-credentials/clear", dir, { name: "reddit" })).toContain("does not hold a credential name");
		expect(existsSync(join(dir, ARCH_CREDENTIALS_FILE))).toBe(false);
	});

	test("set saves sealed through the store; status and clear never carry a value", async () => {
		expect(await route("POST /arch-credentials/set")({ dir }, { name: "bluesky", values: { handle: `@${HANDLE}`, appPassword: PASSWORD } })).toEqual({
			set: true,
		});
		expect(readFileSync(join(dir, ARCH_CREDENTIALS_FILE), "utf8")).not.toContain(PASSWORD);
		expect(await new ArchCredentialStore(dir).get("bluesky")).toEqual({ identifier: HANDLE, password: PASSWORD });

		const status = await route("GET /arch-credentials")({ dir }, {});
		expect(status).toMatchObject({ bluesky: { set: true } });
		expect(JSON.stringify(status)).not.toContain(PASSWORD);
		expect(JSON.stringify(status)).not.toContain(HANDLE);

		expect(await route("POST /arch-credentials/clear")({ dir }, { name: "bluesky" })).toEqual({ cleared: true });
		expect(await route("POST /arch-credentials/clear")({ dir }, { name: "bluesky" })).toEqual({ cleared: false });
		expect(await route("GET /arch-credentials")({ dir }, {})).toEqual({ bluesky: { set: false, setAt: 0 } });
	});

	test("the password is hidden from the service's output as soon as it arrives, even when refused", async () => {
		await refusal("POST /arch-credentials/set", dir, { name: "reddit", values: { handle: HANDLE, appPassword: PASSWORD } });
		expect(redactMessage(`echo ${PASSWORD}`)).not.toContain(PASSWORD);
	});

	test("a damaged file is a fixed refusal", async () => {
		writeFileSync(join(dir, ARCH_CREDENTIALS_FILE), `{"version":1,"entries": ${PASSWORD}`);
		const message = await refusal("GET /arch-credentials", dir, {});
		expect(message).toBe(`${ARCH_CREDENTIALS_FILE} is damaged; nothing was changed`);
		expect(message).not.toContain(PASSWORD);
	});
});

describe("arch-credentials command", () => {
	test("uses the service when it answers: the values go to the route, the command does not seal", async () => {
		const calls: { method: string; path: string; input: unknown }[] = [];
		const call: typeof callControl = async (d, method, path, input) => {
			calls.push({ method, path, input });
			const r = ARCH_CREDENTIAL_ROUTES[`${method} ${path}`];
			if (!r) throw new Error("unknown command");
			return r({ dir: d }, input);
		};
		const viaService = (d: string) => chooseArchCredentials(d, { answers: async () => true, call });

		const piped = term({ stdin: `${HANDLE}\n${PASSWORD}\n` });
		expect(await runArchCredentials("set", "bluesky", dir, piped.t, viaService)).toBe(0);
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /arch-credentials/set"]);
		expect(calls[0]?.input).toEqual({ name: "bluesky", values: { handle: HANDLE, appPassword: PASSWORD } });

		const status = term();
		expect(await runArchCredentials("status", undefined, dir, status.t, viaService)).toBe(0);
		expect(status.out[0]).toMatch(/^bluesky: set on \d{4}-/);

		const cleared = term();
		expect(await runArchCredentials("clear", "bluesky", dir, cleared.t, viaService)).toBe(0);
		expect(cleared.out).toEqual(["bluesky: cleared."]);
		expect(calls.map((c) => c.path)).toEqual(["/arch-credentials/set", "/arch-credentials", "/arch-credentials/clear"]);
		expect([...piped.out, ...status.out, ...cleared.out].join("\n")).not.toContain(PASSWORD);
	});

	test("a bad value is refused before it leaves the command", async () => {
		let called = 0;
		const call: typeof callControl = async () => {
			called++;
			return {};
		};
		const bad = term({ stdin: `${HANDLE}\nshort\n` });
		expect(await runArchCredentials("set", "bluesky", dir, bad.t, (d) => chooseArchCredentials(d, { answers: async () => true, call }))).toBe(1);
		expect(bad.out.join("\n")).toContain("app password is too short");
		expect(called).toBe(0);
	});

	test("the service's refusal is printed as its fixed message; other failures as a fixed one", async () => {
		const refused: typeof callControl = async () => {
			throw new Error("the credential could not be sealed on this machine; nothing was saved");
		};
		const a = term({ stdin: `${HANDLE}\n${PASSWORD}\n` });
		expect(await runArchCredentials("set", "bluesky", dir, a.t, async (d) => serviceArchCredentials(d, refused))).toBe(1);
		expect(a.out).toEqual(["tunelo: the credential could not be sealed on this machine; nothing was saved"]);

		const garbled: typeof callControl = async () => {
			throw new SyntaxError(`Unexpected token in ${PASSWORD}`);
		};
		const b = term({ stdin: `${HANDLE}\n${PASSWORD}\n` });
		expect(await runArchCredentials("set", "bluesky", dir, b.t, async (d) => serviceArchCredentials(d, garbled))).toBe(1);
		expect(b.out).toEqual(["tunelo: the running tunelo did not answer as expected; nothing was changed"]);

		const odd = term();
		expect(await runArchCredentials("status", undefined, dir, odd.t, async (d) => serviceArchCredentials(d, async () => ({ bluesky: PASSWORD })))).toBe(1);
		expect(odd.out).toEqual(["tunelo: the credentials could not be read"]);
		expect([...a.out, ...b.out, ...odd.out].join("\n")).not.toContain(PASSWORD);
	});

	test("seals by itself when no service answers", async () => {
		const call: typeof callControl = async () => {
			throw new Error("not reached");
		};
		const piped = term({ stdin: `${HANDLE}\n${PASSWORD}\n` });
		expect(await runArchCredentials("set", "bluesky", dir, piped.t, (d) => chooseArchCredentials(d, { answers: async () => false, call }))).toBe(0);
		expect(await new ArchCredentialStore(dir).get("bluesky")).toEqual({ identifier: HANDLE, password: PASSWORD });
		// The real channel finds no service in a fresh folder either.
		expect(await controlAnswers(dir)).toBe(false);
	});

	test("end to end over a real control channel", async () => {
		const stop = serveControl({ dir, tunnels: new TunnelService(dir), mcp: new McpHost(dir, { localWrites: () => false }) });
		try {
			for (let i = 0; i < 100 && !existsSync(join(dir, "control.json")); i++) await new Promise((r) => setTimeout(r, 20));
			const piped = term({ stdin: `${HANDLE}\n${PASSWORD}\n` });
			expect(await runArchCredentials("set", "bluesky", dir, piped.t)).toBe(0);
			expect(await new ArchCredentialStore(dir).get("bluesky")).toEqual({ identifier: HANDLE, password: PASSWORD });

			const refused = await callControl(dir, "POST", "/arch-credentials/set", { name: "bluesky", values: { handle: HANDLE } }).catch((e: Error) => e.message);
			expect(refused).toBe("the request does not hold a credential name and its values; nothing was changed");

			const status = term();
			expect(await runArchCredentials("status", undefined, dir, status.t)).toBe(0);
			expect(status.out[0]).toMatch(/^bluesky: set on /);
			expect([...piped.out, ...status.out].join("\n")).not.toContain(PASSWORD);
		} finally {
			stop();
		}
	});
});
