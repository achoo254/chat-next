/**
 * Quick writes: the Chat composer's commands (/nho, /ghi, /nhatky,
 * /thanhtich) run here, on the machine, as one call (two for save_note) of
 * the app's own MCP tool, with no AI turn. /nho and /ghi write to the
 * Knowledge Base in Chat (kb_remember, kb_save_note on Chat's server), each
 * with the op_id the host gives a write (op-log.ts), and link only to Chat's
 * own pages (/kb/d/<id>, /kb/memory?undo=). The user typed the command on a
 * device of their own, so no approval card is shown; the calls go through
 * the service's MCP host (the machine's sign-in, its switches of tool groups,
 * its redaction). A text holding a credential is refused before anything
 * leaves the machine; the app refuses it again on its side.
 *
 * Hành Trình has no undo page: a journal entry or achievement written here
 * can be taken back for an hour by its undo token, which runs the app's
 * delete tool as one of the service's internal calls (never offered to an
 * AI session).
 */
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { QuickWriteError, QuickWriteTarget } from "@achoo254/chat-proto/remote/remote";
import type { AppName } from "../identity/session.ts";
import { toolGroup } from "../mcp/groups.ts";
import { hideNamedSecrets, redact, redactMessage } from "../mcp/redact.ts";

/** What a quick write needs of the service's MCP host. */
export interface QuickWriteHost {
	/** The owner left the group's tools on on this machine. */
	groupOn(group: QuickWriteGroup): boolean;
	/** One of the group's tools, as the service itself (no session). */
	serviceCall(group: QuickWriteGroup, tool: string, args: Record<string, unknown>): Promise<CallToolResult>;
	/** One of the group's internal tools (never listed to an AI). */
	serviceCallInternal(group: QuickWriteGroup, tool: string, args: Record<string, unknown>): Promise<CallToolResult>;
	/** https origin of the web of the app the group's tools live in (Chat for kb); undefined before the machine is signed in. */
	appOrigin(group: QuickWriteGroup): string | undefined;
}

export type QuickWriteGroup = "kb" | "hanhtrinh";

export interface QuickWriteRequest {
	target: QuickWriteTarget;
	text: string;
	title: string;
	/** The device's id of the command: a repeat within REQUEST_TTL_MS gets the first answer; "" for none. */
	requestId?: string;
}

/** How long the answer to a request id is kept for a repeat of it. */
export const REQUEST_TTL_MS = 10 * 60_000;
const MAX_REQUESTS = 200;

export interface QuickWriteOutcome {
	ok: boolean;
	target: QuickWriteTarget;
	title: string;
	link: string;
	undoLink: string;
	undoToken: string;
	error: QuickWriteError;
	message: string;
}

/** The memory topic when the command names none. */
export const DEFAULT_MEMORY_TOPIC = "Ghi nhanh";
/** How long a Hành Trình write can be taken back. */
export const UNDO_TTL_MS = 60 * 60_000;
const MAX_UNDO_TOKENS = 100;
/** Longer texts are refused here; each app has its own, lower limits for some fields. */
const MAX_TEXT_CHARS = 5_000;
const MAX_TITLE_CHARS = 200;
/** An achievement's title holds at most this much; a longer text goes to its description. */
const ACHIEVEMENT_TITLE_CHARS = 300;
const SHORT_TITLE_CHARS = 120;
/** How much of a journal entry names it in the result. */
const NAME_CHARS = 60;

const GROUP_OF: Readonly<Partial<Record<QuickWriteTarget, QuickWriteGroup>>> = {
	[QuickWriteTarget.MEMORY]: "kb",
	[QuickWriteTarget.NOTE]: "kb",
	[QuickWriteTarget.JOURNAL]: "hanhtrinh",
	[QuickWriteTarget.ACHIEVEMENT]: "hanhtrinh",
};

class Refusal extends Error {
	constructor(
		readonly error: QuickWriteError,
		message: string,
	) {
		super(message);
	}
}

/** Whether `text` holds something redaction would hide: a token, a key, a URL password, a secret-named value. */
export function holdsSecret(text: string): boolean {
	return redact(text) !== text || hideNamedSecrets(text) !== text;
}

/** Today on the machine's clock, as YYYY-MM-DD. */
export function localDay(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function shorten(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** The JSON answer of a tool, or the refusal its error says. */
function answerOf(result: CallToolResult): Record<string, unknown> {
	const first = result.content[0];
	const text = first?.type === "text" ? first.text : "";
	if (result.isError === true) throw refusalOf(text);
	try {
		return record(JSON.parse(text));
	} catch {
		throw new Refusal(QuickWriteError.FAILED, "the app answered something other than JSON");
	}
}

/** A tool's error text as a refusal: `{error: {code, message}}` of the apps, or the host's own English. */
function refusalOf(text: string): Refusal {
	let code = "";
	let message = text;
	try {
		const error = record(record(JSON.parse(text)).error);
		code = str(error.code);
		message = str(error.message) || text;
	} catch {
		// Plain text: the host's or the proxy's own message.
	}
	if (code === "secret_detected" || code === "never_remembered") return new Refusal(QuickWriteError.SECRET, redactMessage(message));
	if (text.includes("tunelo login")) return new Refusal(QuickWriteError.SIGNED_OUT, redactMessage(message));
	if (/are off on this machine/.test(text)) return new Refusal(QuickWriteError.OFF, redactMessage(message));
	return new Refusal(QuickWriteError.FAILED, redactMessage(message || "the app refused the write"));
}

/**
 * The origin of the web of the app whose server runs `group`'s tools, from that
 * app's MCP endpoint: Chat for the Knowledge Base, which lives in it. Undefined
 * when it cannot be told (the machine not signed in yet).
 */
export function groupOrigin(group: QuickWriteGroup, endpoint: (app: AppName) => string): string | undefined {
	const app = toolGroup(group)?.app;
	if (app === undefined) return undefined;
	try {
		return new URL(endpoint(app)).origin;
	} catch {
		return undefined;
	}
}

/** A link of the app's own web origin; "" for anything else. */
function ownLink(url: unknown, origin: string | undefined): string {
	if (origin === undefined || typeof url !== "string") return "";
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && parsed.origin === origin ? parsed.href : "";
	} catch {
		return "";
	}
}

interface Undo {
	group: QuickWriteGroup;
	tool: string;
	id: string;
	expires: number;
}

export class QuickWriter {
	private readonly undos = new Map<string, Undo>();
	private readonly requests = new Map<string, { answer: Promise<QuickWriteOutcome>; expires: number }>();

	constructor(
		private readonly host: QuickWriteHost,
		private readonly options: { now?: () => Date; log?: (line: string) => void } = {},
	) {}

	private now(): Date {
		return this.options.now?.() ?? new Date();
	}

	/**
	 * Writes once per request id: a repeat (the device retrying after a timeout) waits for or gets the first answer.
	 * A write that failed is not kept, so its retry writes for real.
	 */
	write(req: QuickWriteRequest): Promise<QuickWriteOutcome> {
		const id = req.requestId ?? "";
		if (id === "") return this.writeOnce(req);
		const now = this.now().getTime();
		for (const [key, kept] of this.requests) if (kept.expires <= now) this.requests.delete(key);
		const kept = this.requests.get(id);
		if (kept !== undefined) return kept.answer;
		while (this.requests.size >= MAX_REQUESTS) {
			const oldest = this.requests.keys().next().value;
			if (oldest === undefined) break;
			this.requests.delete(oldest);
		}
		const answer = this.writeOnce(req).then((out) => {
			if (out.error === QuickWriteError.FAILED) this.requests.delete(id);
			return out;
		});
		this.requests.set(id, { answer, expires: now + REQUEST_TTL_MS });
		return answer;
	}

	private async writeOnce(req: QuickWriteRequest): Promise<QuickWriteOutcome> {
		const base: QuickWriteOutcome = { ok: false, target: req.target, title: "", link: "", undoLink: "", undoToken: "", error: QuickWriteError.UNSPECIFIED, message: "" };
		try {
			const done = await this.run(req);
			this.options.log?.(`quick write: ${QuickWriteTarget[req.target]} ok`);
			return { ...base, ...done, ok: true };
		} catch (err) {
			const refusal = err instanceof Refusal ? err : new Refusal(QuickWriteError.FAILED, redactMessage(err instanceof Error ? err.message : String(err)));
			this.options.log?.(`quick write: ${QuickWriteTarget[req.target]} refused (${QuickWriteError[refusal.error]})`);
			return { ...base, error: refusal.error, message: refusal.message };
		}
	}

	private async run(req: QuickWriteRequest): Promise<Partial<QuickWriteOutcome>> {
		const text = req.text.trim();
		const title = req.title.trim();
		const group = GROUP_OF[req.target];
		if (group === undefined) throw new Refusal(QuickWriteError.INVALID, "unknown target");
		if (text === "") throw new Refusal(QuickWriteError.INVALID, "the text is empty");
		if (text.length > MAX_TEXT_CHARS) throw new Refusal(QuickWriteError.INVALID, `the text is longer than ${MAX_TEXT_CHARS} characters`);
		if (title.length > MAX_TITLE_CHARS || /[\r\n]/.test(title)) throw new Refusal(QuickWriteError.INVALID, `the title must be one line of at most ${MAX_TITLE_CHARS} characters`);
		if (req.target === QuickWriteTarget.NOTE && title === "") throw new Refusal(QuickWriteError.INVALID, "a note needs a title");
		// Nothing holding a credential leaves the machine.
		if (holdsSecret(text) || holdsSecret(title)) throw new Refusal(QuickWriteError.SECRET, "the text holds a secret; nothing was written");
		if (!this.host.groupOn(group)) throw new Refusal(QuickWriteError.OFF, `The ${group} tools are off on this machine`);
		switch (req.target) {
			case QuickWriteTarget.MEMORY:
				return this.remember(title || DEFAULT_MEMORY_TOPIC, text);
			case QuickWriteTarget.NOTE:
				return this.saveNote(title, text);
			case QuickWriteTarget.JOURNAL:
				return this.journal(text);
			default:
				return this.achievement(text);
		}
	}

	private async remember(topic: string, fact: string): Promise<Partial<QuickWriteOutcome>> {
		const answer = answerOf(await this.host.serviceCall("kb", "remember", { topic, fact }));
		if (answer.remembered !== true) throw new Refusal(QuickWriteError.FAILED, "the Knowledge Base did not say it remembered");
		const origin = this.host.appOrigin("kb");
		return { title: str(answer.topic) || topic, link: ownLink(answer.url, origin), undoLink: ownLink(answer.undo_url, origin) };
	}

	/** save_note's two calls: the preview hands the confirm token, the second call saves. */
	private async saveNote(title: string, markdown: string): Promise<Partial<QuickWriteOutcome>> {
		const preview = answerOf(await this.host.serviceCall("kb", "save_note", { title, markdown }));
		const token = str(preview.confirm_token);
		if (token === "") throw new Refusal(QuickWriteError.FAILED, "the Knowledge Base gave no confirm token");
		const saved = answerOf(await this.host.serviceCall("kb", "save_note", { title, markdown, confirm_token: token }));
		const document = record(saved.document);
		if (saved.saved !== true) throw new Refusal(QuickWriteError.FAILED, "the Knowledge Base did not save the note");
		return { title: str(document.title) || title, link: ownLink(document.url, this.host.appOrigin("kb")) };
	}

	private async journal(content: string): Promise<Partial<QuickWriteOutcome>> {
		const answer = answerOf(await this.host.serviceCall("hanhtrinh", "add_journal_entry", { happenedOn: localDay(this.now()), content }));
		const id = str(record(answer.journalEntry).id);
		const origin = this.host.appOrigin("hanhtrinh");
		return {
			title: shorten(content, NAME_CHARS),
			link: origin === undefined ? "" : `${origin}/journal`,
			undoToken: id === "" ? "" : this.keepUndo("hanhtrinh", "delete_journal_entry", id),
		};
	}

	/** On the current job: the newest one without an end date, else the newest one. */
	private async achievement(text: string): Promise<Partial<QuickWriteOutcome>> {
		const summary = answerOf(await this.host.serviceCall("hanhtrinh", "get_profile_summary", {}));
		// Newest start first (ISO dates sort as text), whatever order the app lists them in.
		const positions = (Array.isArray(summary.positions) ? summary.positions.map(record) : []).sort((a, b) => str(b.startDate).localeCompare(str(a.startDate)));
		const job = positions.find((p) => p.endDate === null || p.endDate === undefined) ?? positions[0];
		const positionId = str(job?.id);
		if (positionId === "") throw new Refusal(QuickWriteError.NO_JOB, "Hành Trình has no job to add the achievement to");
		const long = text.length > ACHIEVEMENT_TITLE_CHARS;
		const args = { positionId, kind: "achievement", title: long ? shorten(text, SHORT_TITLE_CHARS) : text, achievedOn: localDay(this.now()), ...(long ? { description: text } : {}) };
		const answer = answerOf(await this.host.serviceCall("hanhtrinh", "add_achievement", args));
		const id = str(record(answer.achievement).id);
		const origin = this.host.appOrigin("hanhtrinh");
		return {
			title: shorten(text, NAME_CHARS),
			link: origin === undefined ? "" : `${origin}/positions`,
			undoToken: id === "" ? "" : this.keepUndo("hanhtrinh", "delete_achievement", id),
		};
	}

	private keepUndo(group: QuickWriteGroup, tool: string, id: string): string {
		const now = this.now().getTime();
		for (const [token, undo] of this.undos) if (undo.expires <= now) this.undos.delete(token);
		// The oldest goes first when too many wait.
		while (this.undos.size >= MAX_UNDO_TOKENS) {
			const oldest = this.undos.keys().next().value;
			if (oldest === undefined) break;
			this.undos.delete(oldest);
		}
		const token = randomUUID();
		this.undos.set(token, { group, tool, id, expires: now + UNDO_TTL_MS });
		return token;
	}

	/** Takes back a write by its undo token, once. */
	async undo(token: string): Promise<QuickWriteOutcome> {
		const base: QuickWriteOutcome = { ok: false, target: QuickWriteTarget.UNSPECIFIED, title: "", link: "", undoLink: "", undoToken: "", error: QuickWriteError.UNSPECIFIED, message: "" };
		const undo = this.undos.get(token);
		if (undo === undefined || undo.expires <= this.now().getTime()) {
			this.undos.delete(token);
			return { ...base, error: QuickWriteError.UNDO_GONE, message: "nothing to take back: the undo token is unknown, used or expired" };
		}
		// Taken while the delete runs, so a second click does not delete twice; given back when it fails.
		this.undos.delete(token);
		const target = undo.tool === "delete_journal_entry" ? QuickWriteTarget.JOURNAL : QuickWriteTarget.ACHIEVEMENT;
		try {
			answerOf(await this.host.serviceCallInternal(undo.group, undo.tool, { id: undo.id }));
			this.options.log?.(`quick write: undo ${undo.tool} ok`);
			return { ...base, ok: true, target };
		} catch (err) {
			const refusal = err instanceof Refusal ? err : new Refusal(QuickWriteError.FAILED, redactMessage(String(err)));
			this.undos.set(token, undo);
			this.options.log?.(`quick write: undo ${undo.tool} failed`);
			return { ...base, target, error: refusal.error, message: refusal.message };
		}
	}
}
