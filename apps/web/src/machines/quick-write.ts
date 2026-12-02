// A quick command of the Chat composer (messaging/ui/quick-commands.ts) sent
// to one of the user's machines as QuickWrite, over the machine's encrypted
// link: the machine writes to the Knowledge Base or Hành Trình with its own
// sign-in, and no AI turn runs. Loaded on demand, with the first command.
//
// The machine is the one the AI panel uses on this device when it is online,
// else the first machine online. None online: nothing is sent and the
// composer keeps the text. A tunelo older than quick writes answers
// ERROR_REASON_UNSUPPORTED_REQUEST: the composer asks for an update.
import { ErrorReason, QuickWriteError, QuickWriteTarget, type QuickWriteResult } from "@achoo254/chat-proto/remote/remote";
import { brand } from "../brand.ts";
import type { QuickCommand, QuickTarget } from "../messaging/ui/quick-commands.ts";
import { rememberedMachine } from "../messaging/ui/use-chat-ai.ts";
import type { LinkHub } from "./link/link-hub.ts";
import { type MachineLink, RemoteError } from "./link/machine-link.ts";
import { kbTarget } from "./cards/kb-answer.ts";
import { isOnline, type MachineEntry } from "./machines-client.ts";

// The composer reaches the account's machines through the same hub as its screenshots.
export { hubOf } from "./native-capture.ts";

/** How long a machine may take to open its link. */
const READY_MS = 6_000;

const TARGETS: Readonly<Record<QuickTarget, QuickWriteTarget>> = {
	memory: QuickWriteTarget.MEMORY,
	note: QuickWriteTarget.NOTE,
	journal: QuickWriteTarget.JOURNAL,
	achievement: QuickWriteTarget.ACHIEVEMENT,
};

/** Why a write did not happen, for the composer to say. */
export type QuickRefusal = "secret" | "signedOut" | "off" | "noJob" | "invalid" | "undoGone" | "failed";

export type QuickOutcome =
	| {
			readonly kind: "done";
			readonly target: QuickTarget;
			readonly machine: string;
			readonly title: string;
			/** Opens what was written; "" when none of the app's own origin came. */
			readonly link: string;
			/** The Knowledge Base's page that takes a memory back (this app's /kb/memory?undo=); "". */
			readonly undoLink: string;
			/** For quickUndo; "" when the machine cannot take it back. */
			readonly undoToken: string;
	  }
	/** No machine of the account is online (or none answers in time). */
	| { readonly kind: "offline" }
	/** The machine's tunelo predates quick writes. */
	| { readonly kind: "outdated"; readonly machine: string }
	| { readonly kind: "refused"; readonly reason: QuickRefusal };

const REFUSALS: Readonly<Partial<Record<QuickWriteError, QuickRefusal>>> = {
	[QuickWriteError.SECRET]: "secret",
	[QuickWriteError.SIGNED_OUT]: "signedOut",
	[QuickWriteError.OFF]: "off",
	[QuickWriteError.NO_JOB]: "noJob",
	[QuickWriteError.INVALID]: "invalid",
	[QuickWriteError.UNDO_GONE]: "undoGone",
};

/**
 * A link of a result, as the composer shows it: for the Knowledge Base (it lives in this app) only this app's
 * own /kb pages, for Hành Trình its own origin; "" for anything else.
 */
export function resultLink(url: string, target: QuickTarget): string {
	if (target !== "memory" && target !== "note") return ownLink(url, brand.hanhtrinhOrigin);
	const kb = kbTarget(url, { chat: brand.kbOrigin, legacy: "" });
	return kb === null ? "" : new URL(kb.href, brand.kbOrigin).href;
}

/** `url` when it is https of `origin`; "" for anything else. */
export function ownLink(url: string, origin: string): string {
	if (url === "") return "";
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && parsed.origin === origin ? parsed.href : "";
	} catch {
		return "";
	}
}

/** The machine quick writes go to: the AI panel's pick when online, else the first one online; null for none. */
export function pickQuickMachine(machines: readonly MachineEntry[], picked: string, nowMs: number): MachineEntry | null {
	const online = machines.filter((m) => m.tunnelUrl !== "" && isOnline(m, nowMs));
	return online.find((m) => m.ref === picked) ?? online[0] ?? null;
}

/** The link to `ref` once open with the machine's info; null when that does not come in time. */
function ready(link: MachineLink, ms = READY_MS): Promise<MachineLink | null> {
	link.start();
	const ok = () => link.snapshot().status.kind === "open" && link.snapshot().info !== null;
	if (ok()) return Promise.resolve(link);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			stop();
			resolve(null);
		}, ms);
		const stop = link.subscribe(() => {
			if (!ok()) return;
			clearTimeout(timer);
			stop();
			resolve(link);
		});
	});
}

function outcomeOf(result: QuickWriteResult, target: QuickTarget, machine: string): QuickOutcome {
	if (!result.ok) return { kind: "refused", reason: REFUSALS[result.error] ?? "failed" };
	return {
		kind: "done",
		target,
		machine,
		title: result.title,
		link: resultLink(result.link, target),
		undoLink: target === "memory" ? resultLink(result.undoLink, target) : "",
		undoToken: result.undoToken,
	};
}

/** Sends one request to `ref`'s link and reads its QuickWriteResult. */
async function ask(hub: LinkHub, ref: string, body: Parameters<MachineLink["request"]>[0]): Promise<QuickWriteResult | "offline" | "outdated"> {
	const link = await ready(hub.link(ref));
	if (link === null) return "offline";
	const release = hub.hold(ref);
	try {
		const frame = await link.request(body);
		if (frame.body.case === "quickWriteResult") return frame.body.value;
		if (frame.body.case === "error" && frame.body.value.reason === ErrorReason.UNSUPPORTED_REQUEST) return "outdated";
		throw new Error("the machine answered something else");
	} catch (err) {
		if (err instanceof RemoteError && err.reason === ErrorReason.UNSUPPORTED_REQUEST) return "outdated";
		throw err;
	} finally {
		release();
	}
}

/** Writes `command` on the account's machine (see pickQuickMachine). */
export async function quickWrite(hub: LinkHub, selfId: number, command: QuickCommand, requestId: string, nowMs = Date.now()): Promise<QuickOutcome> {
	const machines = await hub.refresh().catch(() => hub.directory().machines);
	const machine = pickQuickMachine(machines, rememberedMachine(selfId), nowMs);
	if (machine === null) return { kind: "offline" };
	try {
		const answer = await ask(hub, machine.ref, { case: "quickWrite", value: { target: TARGETS[command.target], text: command.text, title: command.title, requestId } });
		if (answer === "offline") return { kind: "offline" };
		if (answer === "outdated") return { kind: "outdated", machine: machine.name };
		return outcomeOf(answer, command.target, machine.ref);
	} catch {
		return { kind: "refused", reason: "failed" };
	}
}

/** Takes back a write by its undo token, on the machine that made it; true once done. */
export async function quickUndo(hub: LinkHub, machine: string, undoToken: string): Promise<true | QuickRefusal> {
	try {
		const answer = await ask(hub, machine, { case: "quickWriteUndo", value: { undoToken } });
		if (typeof answer === "string") return "failed";
		return answer.ok ? true : (REFUSALS[answer.error] ?? "failed");
	} catch {
		return "failed";
	}
}
