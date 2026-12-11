// The detail of a consent log line about messages between AI sessions, said
// in the user's language. The machine writes it in fixed English forms
// (apps/agent session messages and the switches); a detail in no known form
// is shown as the machine wrote it.
import type { MachinesCopy } from "./copy-vi.ts";

type DetailCopy = MachinesCopy["detail"]["auditDetail"];
type MessageEvent = keyof DetailCopy["messageEvents"];
type MessageNote = keyof DetailCopy["messageNotes"];

const MESSAGE = /^(received|accepted|dropped|forwarded|expired) \S+ (forwarded from|from) (.+) (\S+) · (\d+) B(?: · (.+))?$/;
const SENT = /^sent to (.+) (\S+) \((put in, whole session|waiting there)\)$/;
const PAIR_THERE = /^(granted|revoked) the whole-session pair with (\S+) there$/;
const PAIR_REVOKED = /^revoked the whole-session pair with (.+) (\S+)$/;

function isKey<T extends object>(table: T, key: string): key is Extract<keyof T, string> {
	return Object.hasOwn(table, key);
}

function messageLine(m: RegExpExecArray, copy: DetailCopy): string | null {
	const [, event = "", via = "", machine = "", thread = "", bytes = "0", note] = m;
	if (!isKey(copy.messageEvents, event)) return null;
	const source = via === "from" ? copy.fromSession(thread, machine) : copy.forwardedFromSession(thread, machine);
	const parts = [copy.messageEvents[event as MessageEvent], source, copy.size(Number(bytes))];
	if (note !== undefined) {
		if (!isKey(copy.messageNotes, note)) return null;
		const said = copy.messageNotes[note as MessageNote];
		if (said !== "") parts.push(said);
	}
	return parts.join(" · ");
}

/** The detail as the user reads it, or null to show it as written. */
export function sessionAuditDetail(action: string, detail: string, copy: DetailCopy): string | null {
	if (action === "session_messages_switch" || action === "machine_ssh_switch") {
		return detail === "on" ? copy.on : detail === "off" ? copy.off : null;
	}
	if (action !== "session_message") return null;
	const message = MESSAGE.exec(detail);
	if (message !== null) return messageLine(message, copy);
	const sent = SENT.exec(detail);
	if (sent !== null) return copy.sentTo(sent[2] ?? "", sent[1] ?? "", sent[3] === "waiting there");
	const there = PAIR_THERE.exec(detail);
	if (there !== null) return copy.pairThere(there[1] === "granted", there[2] ?? "");
	const revoked = PAIR_REVOKED.exec(detail);
	if (revoked !== null) return copy.pairRevoked(revoked[2] ?? "", revoked[1] ?? "");
	return null;
}
