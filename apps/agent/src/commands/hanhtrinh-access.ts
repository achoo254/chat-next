// `tunelo config hanhtrinh [off|on|money]`: how far an AI on this machine
// reaches into the owner's Hành Trình (AgentConfig.hanhtrinhAccess). Off (the
// default): `tunelo login` does not ask for it and its tools are not served.
// On: records, read and write. Money: income and salary too (`ht:money`).
//
// Widening (to on or money) asks the person at the keyboard, as
// `mcp-local-writes on` does: only when stdin and stdout are a terminal and
// they type "yes". Narrowing always works. The running service makes the
// change when its control channel answers (it owns config.json); otherwise
// the command writes it itself. Every change goes to the consent log.
//
// The level decides what the next `tunelo login` asks for: a wider level
// needs a new sign-in, a narrower one leaves the current sign-in holding the
// wider access until `tunelo login --force`.
import { join } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { ConfigStore, HANHTRINH_ACCESS_LEVELS, type HanhtrinhAccess, configDir, hanhtrinhAccessOf } from "../config.ts";
import { callControl, controlAnswers } from "../control-socket.ts";
import { AuditLog } from "../safety/audit-log.ts";
import { type Terminal, processTerminal } from "./mcp-local-writes.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

/** Where the level is read and changed: the running service, or config.json when it does not answer. */
export interface HanhtrinhAccessStore {
	get(): Promise<HanhtrinhAccess>;
	set(level: HanhtrinhAccess): Promise<HanhtrinhAccess>;
}

export const NEEDS_TERMINAL_HANHTRINH =
	"tunelo: turning Hành Trình on needs a person at a terminal. Run `tunelo config hanhtrinh on` (or `money`) yourself in a terminal window (not from an AI client, a script or a pipe) and type yes when asked.";

const RANK: Record<HanhtrinhAccess, number> = { off: 0, intel: 1, on: 2, money: 3 };

const CONFIRM_QUESTION: Record<HanhtrinhAccess, string> = {
	off: "",
	intel: 'This machine could then send the security news it reads in the chats you marked to your private Tình báo in Hành Trình (no AI session gets Hành Trình tools). Type "yes" to turn it on: ',
	on: 'AI sessions on this machine could then read and change your Hành Trình records, and the machine sends security news to your Tình báo. Type "yes" to turn it on: ',
	money: 'AI sessions on this machine could then also read your income and salary, and the machine sends security news to your Tình báo. Type "yes" to allow it: ',
};

/** The control channel's body for a change. */
export const hanhtrinhAccessInput = z.object({ level: z.enum(HANHTRINH_ACCESS_LEVELS) });
const hanhtrinhAccessAnswer = z.object({ level: z.enum(HANHTRINH_ACCESS_LEVELS) });

/** Sets the level in `config` and logs it; for the service's control route and the command without a service. */
export function applyHanhtrinhAccess(config: ConfigStore, audit: AuditLog, level: HanhtrinhAccess): HanhtrinhAccess {
	config.update((c) => {
		if (level === "off") delete c.hanhtrinhAccess;
		else c.hanhtrinhAccess = level;
	});
	audit.write({ device: "local", action: "hanhtrinh_access", path: "", detail: level });
	return hanhtrinhAccessOf(config.get());
}

export function describeHanhtrinhAccess(level: HanhtrinhAccess): string[] {
	const state =
		level === "intel"
			? "Hành Trình on this machine: intel. The machine hands the security news it reads to your private Tình báo; no AI session here gets Hành Trình tools."
			: level === "money"
			? "Hành Trình on this machine: money. AI sessions here may read and change your records, income and salary included; security news read here also goes to your Tình báo."
			: level === "on"
				? "Hành Trình on this machine: on. AI sessions here may read and change your records; income and salary stay out of reach. Security news read here also goes to your Tình báo."
				: "Hành Trình on this machine: off (default). Its tools are not served here and `tunelo login` does not ask for it.";
	return [state, "Change it with `tunelo config hanhtrinh off|intel|on|money` (everything above off asks in a terminal)."];
}

/** The service when it answers, else config.json in `dir`. */
export function defaultHanhtrinhAccessStore(dir: string): HanhtrinhAccessStore {
	const offline = () => new ConfigStore(dir);
	return {
		async get() {
			if (await controlAnswers(dir)) return hanhtrinhAccessAnswer.parse(await callControl(dir, "GET", "/hanhtrinh-access")).level;
			return hanhtrinhAccessOf(offline().get());
		},
		async set(level) {
			if (await controlAnswers(dir)) return hanhtrinhAccessAnswer.parse(await callControl(dir, "POST", "/hanhtrinh-access", { level })).level;
			return applyHanhtrinhAccess(offline(), new AuditLog(join(dir, "audit.jsonl")), level);
		},
	};
}

function parseLevel(action: string | undefined): HanhtrinhAccess | "status" {
	const chosen = (action ?? "status").toLowerCase();
	if (chosen === "status") return chosen;
	const level = HANHTRINH_ACCESS_LEVELS.find((l) => l === chosen);
	if (!level) throw new Error(`unknown action ${chosen}: use off, intel, on or money`);
	return level;
}

/** Runs the command against `store`; returns the exit code. */
export async function runHanhtrinhAccess(action: string | undefined, store: HanhtrinhAccessStore, term: Terminal): Promise<number> {
	const chosen = parseLevel(action);
	const before = await store.get();
	if (chosen === "status" || chosen === before) {
		if (chosen !== "status") term.print("Nothing changed.");
		for (const line of describeHanhtrinhAccess(before)) term.print(line);
		return 0;
	}
	const widens = RANK[chosen] > RANK[before];
	if (widens) {
		if (!term.interactive) {
			term.printError(NEEDS_TERMINAL_HANHTRINH);
			return 1;
		}
		const answer = (await term.ask(CONFIRM_QUESTION[chosen]).catch(() => "")).trim().toLowerCase();
		if (answer !== "yes") {
			term.print(`Nothing changed: Hành Trình stays ${before}.`);
			return 1;
		}
	}
	const after = await store.set(chosen);
	for (const line of describeHanhtrinhAccess(after)) term.print(line);
	term.print(
		widens
			? "This needs a new sign-in: run `tunelo login` and approve it in the browser."
			: "The current sign-in still holds the wider access until you run `tunelo login --force`.",
	);
	return 0;
}

/** Adds `hanhtrinh` under `tunelo config`. */
export function registerHanhtrinhAccessCommand(config: Command, exits: Exits): void {
	config
		.command("hanhtrinh [level]", { hidden: true })
		.description(
			"how far AI on this machine reaches into Hành Trình: off (default), intel (only hands security news read in marked chats to your private Tình báo, no AI tools), on (AI records, and the same news hand-over), money (also income and salary, and the same news hand-over); each above off asks in a terminal; no level shows it",
		)
		.action(exits((level: string | undefined) => runHanhtrinhAccess(level, defaultHanhtrinhAccessStore(configDir()), processTerminal())));
}
