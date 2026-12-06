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
//
// When the service answers on the control channel, set, clear and status go
// through it (arch-credentials-routes.ts): it runs in the user's session and
// can always reach the key store, which this process may not (macOS over
// ssh: the login Keychain only opens in the GUI session). Without a service
// the command seals and writes the file itself.
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { readHiddenLine } from "../advisor/cli-advisor-command.ts";
import {
	ArchCredentialStore,
	type BlueskyCredentials,
	CREDENTIAL_NAMES,
	type CredentialName,
	CredentialError,
	type CredentialStatus,
	checkCredentials,
	isCredentialName,
} from "../arch-intel/connectors/arch-credentials.ts";
import { configDir } from "../config.ts";
import { callControl, controlAnswers } from "../control-socket.ts";
import { archCredentialClearAnswer, archCredentialStatusAnswer } from "./arch-credentials-routes.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

/** Most bytes read from stdin. */
const STDIN_MAX = 4096;
const CANCELLED = "cancelled; nothing was changed";
const SERVICE_FAILED = "the running tunelo did not answer as expected; nothing was changed";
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

/** Where the credentials are read and changed: the running service, or the file of this config folder. */
export interface ArchCredentialsBackend {
	status(): Promise<CredentialStatus>;
	set(name: CredentialName, values: BlueskyCredentials): Promise<void>;
	clear(name: CredentialName): Promise<boolean>;
}

/** The store in `dir`, sealed by this process. */
export function localArchCredentials(dir: string): ArchCredentialsBackend {
	const store = new ArchCredentialStore(dir);
	return {
		status: async () => store.status(),
		set: (name, values) => store.set(name, values),
		clear: async (name) => store.clear(name),
	};
}

/**
 * A call to the service; its refusal is passed on as a CredentialError. The
 * route answers only fixed messages (arch-credentials-routes.ts), every
 * answer of the channel is redacted, and the channel's own failures (not
 * running, not JSON) are fixed too.
 */
async function askService(call: typeof callControl, dir: string, method: string, path: string, input?: unknown): Promise<unknown> {
	try {
		return await call(dir, method, path, input);
	} catch (err) {
		throw new CredentialError(err instanceof SyntaxError || !(err instanceof Error) ? SERVICE_FAILED : err.message);
	}
}

/** The running service's store, through its control channel; it seals. */
export function serviceArchCredentials(dir: string, call: typeof callControl = callControl): ArchCredentialsBackend {
	return {
		status: async () => archCredentialStatusAnswer.parse(await askService(call, dir, "GET", "/arch-credentials")),
		set: async (name, values) => {
			await askService(call, dir, "POST", "/arch-credentials/set", { name, values: { handle: values.identifier, appPassword: values.password } });
		},
		clear: async (name) => archCredentialClearAnswer.parse(await askService(call, dir, "POST", "/arch-credentials/clear", { name })).cleared,
	};
}

/** How the command finds and calls the service; tests replace them. */
export interface ServiceChannel {
	answers: typeof controlAnswers;
	call: typeof callControl;
}

/** The service when it answers on `dir`'s control channel, else the file itself. */
export async function chooseArchCredentials(dir: string, channel: ServiceChannel = { answers: controlAnswers, call: callControl }): Promise<ArchCredentialsBackend> {
	return (await channel.answers(dir)) ? serviceArchCredentials(dir, channel.call) : localArchCredentials(dir);
}

/** A failure as printed: the store's and the service's refusals are fixed texts; anything else becomes `fallback`. */
function fixedMessage(err: unknown, fallback: string): string {
	return err instanceof CredentialError ? err.message : fallback;
}

/**
 * Runs the command against the config folder `dir`; returns the exit code.
 * `backend` picks where the change happens (the service when it answers).
 */
export async function runArchCredentials(
	action: string,
	name: string | undefined,
	dir: string,
	term: CredentialsTerminal,
	backend: (dir: string) => Promise<ArchCredentialsBackend> = (d) => chooseArchCredentials(d),
): Promise<number> {
	if (action === "status") {
		try {
			for (const line of describe(await (await backend(dir)).status())) term.print(line);
		} catch (err) {
			term.printError(`tunelo: ${fixedMessage(err, "the credentials could not be read")}`);
			return 1;
		}
		return 0;
	}
	if ((action !== "set" && action !== "clear") || name === undefined || !isCredentialName(name)) {
		term.printError(`tunelo: ${USAGE}`);
		return 1;
	}
	const store = await backend(dir);
	if (action === "clear") {
		try {
			term.print((await store.clear(name)) ? `${name}: cleared.` : `${name}: was not set.`);
		} catch (err) {
			term.printError(`tunelo: ${fixedMessage(err, "the credential could not be cleared; nothing was changed")}`);
			return 1;
		}
		return 0;
	}
	try {
		// Checked here too, so a bad value is refused before it leaves this process.
		await store.set(name, checkCredentials(name, await blueskyValues(term)));
	} catch (err) {
		// Fixed messages only (CredentialError, the service's refusals, CANCELLED): never a value.
		term.printError(`tunelo: ${fixedMessage(err, CANCELLED)}`);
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
