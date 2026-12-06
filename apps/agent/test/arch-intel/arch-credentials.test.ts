// `tunelo arch-credentials`: the Bluesky handle and app password are read from
// a terminal (password without echo) or, without one, as lines 1 and 2 of
// stdin; they are kept sealed on the machine (the file never holds them in
// clear), never printed, and a refusal never quotes them.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ARCH_CREDENTIALS_FILE, ArchCredentialStore } from "../../src/arch-intel/connectors/arch-credentials.ts";
import { type CredentialsTerminal, runArchCredentials } from "../../src/commands/arch-credentials.ts";

const PASSWORD = "abcd-efgh-ijkl-mnop";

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

describe("arch-credentials", () => {
	test("set bluesky from stdin (no terminal), status, clear", async () => {
		const dir = mkdtempSync(join(tmpdir(), "arch-cred-"));
		const piped = term({ stdin: `@reader.example.com\n${PASSWORD}\n` });
		expect(await runArchCredentials("set", "bluesky", dir, piped.t)).toBe(0);
		expect(readFileSync(join(dir, ARCH_CREDENTIALS_FILE), "utf8")).not.toContain(PASSWORD);
		expect(await new ArchCredentialStore(dir).get("bluesky")).toEqual({ identifier: "reader.example.com", password: PASSWORD });

		const status = term();
		expect(await runArchCredentials("status", undefined, dir, status.t)).toBe(0);
		expect(status.out[0]).toMatch(/^bluesky: set on \d{4}-/);

		const cleared = term();
		expect(await runArchCredentials("clear", "bluesky", dir, cleared.t)).toBe(0);
		expect(new ArchCredentialStore(dir).has("bluesky")).toBe(false);
		expect([...piped.out, ...status.out, ...cleared.out].join("\n")).not.toContain(PASSWORD);
	});

	test("set bluesky in a terminal asks the handle, then the password", async () => {
		const dir = mkdtempSync(join(tmpdir(), "arch-cred-"));
		const tty = term({ interactive: true, answers: ["reader.example.com", PASSWORD] });
		expect(await runArchCredentials("set", "bluesky", dir, tty.t)).toBe(0);
		expect(new ArchCredentialStore(dir).has("bluesky")).toBe(true);
	});

	test("a bad value is refused with a fixed message; unknown names and reddit are refused", async () => {
		const dir = mkdtempSync(join(tmpdir(), "arch-cred-"));
		const bad = term({ stdin: "reader.example.com\nshort\n" });
		expect(await runArchCredentials("set", "bluesky", dir, bad.t)).toBe(1);
		expect(bad.out.join("\n")).toContain("app password is too short");
		expect(bad.out.join("\n")).not.toContain("short\n");
		const reddit = term({ stdin: "id\nsecret\n" });
		expect(await runArchCredentials("set", "reddit", dir, reddit.t)).toBe(1);
		expect(new ArchCredentialStore(dir).status()).toEqual({ bluesky: { set: false, setAt: 0 } });
	});
});
