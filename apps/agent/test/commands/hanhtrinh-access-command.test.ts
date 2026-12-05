// `tunelo config hanhtrinh`: widening (on) goes through only for a
// person at a terminal who types yes; narrowing and the state always work,
// and each change says what the sign-in needs next.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	NEEDS_TERMINAL_HANHTRINH,
	defaultHanhtrinhAccessStore,
	runHanhtrinhAccess,
} from "../../src/commands/hanhtrinh-access.ts";
import type { Terminal } from "../../src/commands/mcp-local-writes.ts";
import { ConfigStore, hanhtrinhAccessOf } from "../../src/config.ts";

function terminal(interactive: boolean, answer = "yes"): Terminal & { out: string[]; err: string[]; asked: number } {
	const t = {
		interactive,
		out: [] as string[],
		err: [] as string[],
		asked: 0,
		ask: async () => {
			t.asked++;
			return answer;
		},
		print: (line: string) => void t.out.push(line),
		printError: (line: string) => void t.err.push(line),
	};
	return t;
}

describe("tunelo config hanhtrinh", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tunelo-hanhtrinh-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	// No service answers in a fresh folder: the command writes config.json itself.
	const run = (action: string | undefined, t: Terminal) => runHanhtrinhAccess(action, defaultHanhtrinhAccessStore(dir), t);
	const level = () => new ConfigStore(dir).get().hanhtrinhAccess;
	const audit = () => {
		try {
			return readFileSync(join(dir, "audit.jsonl"), "utf8");
		} catch {
			return "";
		}
	};

	test("no level shows off by default and how to change it", async () => {
		const t = terminal(false);
		expect(await run(undefined, t)).toBe(0);
		expect(t.out.join("\n")).toContain("Hành Trình on this machine: off (default)");
		expect(t.out.join("\n")).toContain("tunelo config hanhtrinh off|on");
		expect(audit()).toBe("");
	});

	test("on without a terminal is refused before asking, and nothing changes", async () => {
		for (const action of ["on"]) {
			const t = terminal(false);
			expect(await run(action, t)).toBe(1);
			expect(t.asked).toBe(0);
			expect(t.err).toEqual([NEEDS_TERMINAL_HANHTRINH]);
		}
		expect(level()).toBeUndefined();
		expect(audit()).toBe("");
	});

	test("on at a terminal without yes changes nothing", async () => {
		const t = terminal(true, "no");
		expect(await run("on", t)).toBe(1);
		expect(t.asked).toBe(1);
		expect(level()).toBeUndefined();
	});

	test("on at a terminal with yes turns it on, logs the consent and asks for a new sign-in", async () => {
		const t = terminal(true, " YES \n");
		expect(await run("on", t)).toBe(0);
		expect(level()).toBe("on");
		expect(audit()).toMatch(/"action":"hanhtrinh_access".*"detail":"on"/);
		expect(t.out.join("\n")).toContain("run `tunelo login`");
	});

	test("levels of earlier versions are no longer actions, and config.json holding one reads as on", async () => {
		const t = terminal(true);
		await expect(run("money", t)).rejects.toThrow("use off or on");
		new ConfigStore(dir).update((c) => (c.hanhtrinhAccess = "money" as never));
		expect(hanhtrinhAccessOf(new ConfigStore(dir).get())).toBe("on");
	});

	test("narrowing works without a terminal and says the sign-in keeps the wider access until --force", async () => {
		new ConfigStore(dir).update((c) => (c.hanhtrinhAccess = "on"));
		const toOff = terminal(false);
		expect(await run("OFF", toOff)).toBe(0);
		expect(toOff.asked).toBe(0);
		expect(level()).toBeUndefined();
		expect(toOff.out.join("\n")).toContain("tunelo login --force");
		expect(audit()).toMatch(/"detail":"off"/);
	});

	test("off when already off changes nothing and asks nothing", async () => {
		const t = terminal(false);
		expect(await run("off", t)).toBe(0);
		expect(t.out[0]).toBe("Nothing changed.");
		expect(audit()).toBe("");
	});

	test("an unknown level is an error", async () => {
		await expect(run("all", terminal(true))).rejects.toThrow(/use off or on/);
	});
});
