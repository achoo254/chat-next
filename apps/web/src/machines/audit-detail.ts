// The detail of a consent log line about messages between AI sessions and SSH
// between the account's machines, said in the user's language. The machine
// writes it in fixed English forms (apps/agent session messages, its SSH pipe
// host and the switches); a detail in no known form is shown as written.
import type { MachinesCopy } from "./copy-vi.ts";

type DetailCopy = MachinesCopy["detail"]["auditDetail"];
type MessageEvent = keyof DetailCopy["messageEvents"];
type MessageNote = keyof DetailCopy["messageNotes"];
type SshReason = keyof DetailCopy["sshReasons"];

const MESSAGE = /^(received|accepted|dropped|forwarded|expired) \S+ (forwarded from|from) (.+) (\S+) · (\d+) B(?: · (.+))?$/;
const SENT = /^sent to (.+) (\S+) \((put in, whole session|waiting there)\)$/;
const PAIR_THERE = /^(granted|revoked) the whole-session pair with (\S+) there$/;
const PAIR_REVOKED = /^revoked the whole-session pair with (.+) (\S+)$/;
const SHELL_OPENED = /^opened shell (\S+)$/;
const SHELL_CLOSED = /^closed shell (\S+) · (\d+) s(?: · (\S+))?$/;
const PORT_OPENED = /^opened :(\d+)$/;
const PORT_CLOSED = /^closed :(\d+) · (direct|relay) · (\d+) B in · (\d+) B out · (\d+) s(?: · (\S+))?$/;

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

/** Why a link closed, said; a reason it does not know stays as written. */
function reasonText(reason: string | undefined, copy: DetailCopy): string[] {
	if (reason === undefined) return [];
	return [isKey(copy.sshReasons, reason) ? copy.sshReasons[reason as SshReason] : reason];
}

function sshLine(detail: string, copy: DetailCopy): string | null {
	const shellOpened = SHELL_OPENED.exec(detail);
	if (shellOpened !== null) return copy.sshShellOpened(shellOpened[1] ?? "");
	const shellClosed = SHELL_CLOSED.exec(detail);
	if (shellClosed !== null) {
		return [copy.sshShellClosed(shellClosed[1] ?? ""), copy.duration(Number(shellClosed[2])), ...reasonText(shellClosed[3], copy)].join(" · ");
	}
	const portOpened = PORT_OPENED.exec(detail);
	if (portOpened !== null) return copy.sshPortOpened(portOpened[1] ?? "");
	const portClosed = PORT_CLOSED.exec(detail);
	if (portClosed === null) return null;
	const [, port = "", path = "relay", bytesIn = "0", bytesOut = "0", seconds = "0", reason] = portClosed;
	return [
		copy.sshPortClosed(port),
		path === "direct" ? copy.sshPaths.direct : copy.sshPaths.relay,
		copy.sshTraffic(copy.size(Number(bytesIn)), copy.size(Number(bytesOut))),
		copy.duration(Number(seconds)),
		...reasonText(reason, copy),
	].join(" · ");
}

/** The detail as the user reads it, or null to show it as written. */
export function machineAuditDetail(action: string, detail: string, copy: DetailCopy): string | null {
	if (action === "session_messages_switch" || action === "machine_ssh_switch") {
		return detail === "on" ? copy.on : detail === "off" ? copy.off : null;
	}
	if (action === "machine_ssh") return sshLine(detail, copy);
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
