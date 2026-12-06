// `tunelo arch-credentials`: the credentials the Architecture reader needs on
// this machine for the networks that require a sign-in (for now Bluesky's app
// password; arch-intel/connectors/arch-credentials.ts). They stay on the
// machine, sealed with the user's key store, and never go to Chat.
//
//   tunelo arch-credentials status
//   tunelo arch-credentials set bluesky      (asks the handle, then the app password without echo)
//   printf '%s\n%s\n' "$HANDLE" "$APP_PASSWORD" | tunelo arch-credentials set bluesky
//                                            (not a terminal: line 1 the handle, line 2 the app password)
//   tunelo arch-credentials clear bluesky
//
// Values are never taken from the command line (they would show in the
// process list and the shell's history) and never printed; every refusal is a
// fixed message. The running service reads the file again before each poll,
// so a change applies without a restart.
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { readHiddenLine } from "../advisor/cli-advisor-command.ts";
import { ArchCredentialStore, CREDENTIAL_NAMES, type CredentialStatus, isCredentialName } from "../arch-intel/connectors/arch-credentials.ts";
import { configDir } from "../config.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

/** Most bytes read from stdin. */
const STDIN_MAX = 4096;
const CANCELLED = "cancelled; nothing was changed";
const USAGE = `use status, set <${CREDENTIAL_NAMES.join("|")}> or clear <${CREDENTIAL_NAMES.join("|")}>`;

/** Where the values come from and where messages go. */
export interface CredentialsTerminal {
	/** stdin is a terminal. */
	interactive: boolean;
	ask(prompt: string): Promise<string>;
	askHidden(prompt: string): Promise<string>;
	/** stdin to its end, when it is not a terminal. */
	readStdin(): Promise<string>;
	print(line: string): void;
	printError(line: string): void;
}

function describe(status: CredentialStatus): string[] {
	return CREDENTIAL_NAMES.map((name) => {
		const s = status[name];
		return s.set ? `${name}: set on ${new Date(s.setAt).toISOString()}` : `${name}: not set`;
	});
}

/** The handle and app password: asked in a terminal, else lines 1 and 2 of stdin. */
async function blueskyValues(term: CredentialsTerminal): Promise<{ identifier: string; password: string }> {
	if (term.interactive) {
		const identifier = await term.ask("Bluesky handle (e.g. name.bsky.social): ");
		const password = await term.askHidden("Bluesky app password (not shown): ");
		return { identifier, password };
	}
	const [identifier = "", password = ""] = (await term.readStdin()).split(/\r?\n/);
	return { identifier, password };
}

/** Runs the command against the config folder `dir`; returns the exit code. */
export async function runArchCredentials(action: string, name: string | undefined, dir: string, term: CredentialsTerminal): Promise<number> {
	const store = new ArchCredentialStore(dir);
	if (action === "status") {
		for (const line of describe(store.status())) term.print(line);
		return 0;
	}
	if ((action !== "set" && action !== "clear") || name === undefined || !isCredentialName(name)) {
		term.printError(`tunelo: ${USAGE}`);
		return 1;
	}
	if (action === "clear") {
		term.print(store.clear(name) ? `${name}: cleared.` : `${name}: was not set.`);
		return 0;
	}
	try {
		await store.set(name, await blueskyValues(term));
	} catch (err) {
		// Fixed messages only (CredentialError, CANCELLED): never a value.
		term.printError(`tunelo: ${err instanceof Error && err.name === "CredentialError" ? err.message : CANCELLED}`);
		return 1;
	}
	term.print(`${name}: set. The Architecture reader uses it from its next poll.`);
	return 0;
}

function readStdin(): Promise<string> {
	const input = process.stdin;
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		input.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > STDIN_MAX) {
				input.destroy();
				reject(new Error("too long"));
				return;
			}
			chunks.push(chunk);
		});
		input.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		input.once("error", reject);
	});
}

async function askLine(prompt: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await rl.question(prompt);
	} finally {
		rl.close();
	}
}

function processTerminal(): CredentialsTerminal {
	return {
		interactive: process.stdin.isTTY === true,
		ask: askLine,
		askHidden: readHiddenLine,
		readStdin,
		print: (line) => console.log(line),
		printError: (line) => console.error(line),
	};
}

/** Adds `tunelo arch-credentials`, kept off the help like the other commands only a person at the machine runs. */
export function registerArchCredentialsCommand(program: Command, exits: Exits): void {
	program
		.command("arch-credentials <action> [name]", { hidden: true })
		.description("credentials of the Architecture reader on this machine: status, set bluesky (asks in a terminal; else handle and app password as lines 1 and 2 of stdin), clear bluesky")
		.action(exits((action: string, name: string | undefined) => runArchCredentials(action, name, configDir(), processTerminal())));
}
