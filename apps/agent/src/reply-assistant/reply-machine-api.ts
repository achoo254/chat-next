// The reply assistant's calls to the chat server with the machine secret
// (MachineAgentService: BeginChatAnalysis, PutChatAnalysis,
// PutContactSuggestions), in Connect JSON. Only the result of a run goes up:
// never a credential, a source's address or a tool's raw answer.
import { call } from "../machine-api.ts";
import { isMarksKey } from "./name-marks.ts";

export type ContactRole = "boss" | "colleague" | "other_dept" | "family";
export type OpenItemDirection = "owner_owes" | "they_owe";

const ROLE_WIRE: Readonly<Record<ContactRole, string>> = {
	boss: "CONTACT_ROLE_BOSS",
	colleague: "CONTACT_ROLE_COLLEAGUE",
	other_dept: "CONTACT_ROLE_OTHER_DEPT",
	family: "CONTACT_ROLE_FAMILY",
};
const DIRECTION_WIRE: Readonly<Record<OpenItemDirection, string>> = {
	owner_owes: "OPEN_ITEM_DIRECTION_OWNER_OWES",
	they_owe: "OPEN_ITEM_DIRECTION_THEY_OWE",
};

/** A profile the owner keeps of a person of the chat, as the prompt needs it. */
export interface BeginProfile {
	userId: number;
	displayName: string;
	addressForm: string;
	role: ContactRole | "";
	department: string;
	projects: string[];
	notes: string;
	aiSummary: string;
	aiTopics: string[];
}

export interface BeginOpenItem {
	id: number;
	userId: number;
	/** The chat it came from. */
	chatId: number;
	text: string;
	direction: OpenItemDirection | "";
	/** Unix seconds; 0 without one. */
	dueAt: number;
	/** Unix seconds. */
	createdAt: number;
}

/** Someone the run may name in what the owner reads, and nothing else. */
export interface BeginPerson {
	userId: number;
	name: string;
	inChat: boolean;
}

/** Messages one after another, from the oldest to the newest seq, and how many there are. */
export interface MessageSpan {
	fromSeq: number;
	toSeq: number;
	messages: number;
}

/** Messages after `afterSeq` and before `beforeSeq` that no analysis has all read; 0 and 0 for none. */
export interface UnreadRange {
	afterSeq: number;
	beforeSeq: number;
}

export function inUnread({ afterSeq, beforeSeq }: UnreadRange, seq: number): boolean {
	return seq > afterSeq && seq < beforeSeq;
}

export interface BeginAnalysis {
	runId: number;
	fromSeq: number;
	throughSeq: number;
	pendingSeqs: number[];
	/** Messages of wasUnread the run reads that waited when they came; they may have been answered. */
	caughtUpSeqs: number[];
	/** What the run reads, oldest first; none from older servers. */
	spans: MessageSpan[];
	/** What is unread once the run is done. */
	unread: UnreadRange;
	/** What was unread before it: up to fromSeq, an earlier analysis read every other message. */
	wasUnread: UnreadRange;
	private: boolean;
	peerUserId: number;
	profiles: BeginProfile[];
	openItems: BeginOpenItem[];
	/** Closed in the last 30 days; none from older servers. */
	closedItems: BeginOpenItem[];
	/** None from older servers. */
	people: BeginPerson[];
	/** The key of the run's name marks (name-marks.ts); "" for a run without them. */
	marksKey: string;
	voiceExamples: { draft: string; sent: string }[];
	/** "now", "later", "info" or "" (none). */
	inboxLevel: string;
	/** The server's pick of the strong model for this run (deep, boss, NOW, within the cap). */
	opus: boolean;
	runsLeft: number;
	opusRunsLeft: number;
	/** What the owner tells the AI about this chat; "" for nothing (also from older servers). */
	instructions: string;
}

function rec(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function num(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) ? n : 0;
}
function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}
function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}
function strings(value: unknown): string[] {
	return list(value).filter((v): v is string => typeof v === "string");
}
function fromWire<T extends string>(table: Readonly<Record<T, string>>, value: unknown): T | "" {
	const found = (Object.keys(table) as T[]).find((key) => table[key] === value);
	return found ?? "";
}

function itemOf(json: unknown): BeginOpenItem {
	const x = rec(json);
	return {
		id: num(x.id),
		userId: num(x.profileUserId),
		chatId: num(x.chatId),
		text: str(x.text),
		direction: fromWire(DIRECTION_WIRE, x.direction),
		dueAt: num(x.dueAt),
		createdAt: num(x.createdAt),
	};
}

/** The answer of BeginChatAnalysis, from its JSON. */
export function beginOf(json: unknown): BeginAnalysis {
	const r = rec(json);
	return {
		runId: num(r.runId),
		fromSeq: num(r.fromSeq),
		throughSeq: num(r.throughSeq),
		pendingSeqs: list(r.pendingSeqs).map(num).filter((n) => n > 0),
		caughtUpSeqs: list(r.caughtUpSeqs).map(num).filter((n) => n > 0),
		spans: list(r.spans).map((s) => {
			const x = rec(s);
			return { fromSeq: num(x.fromSeq), toSeq: num(x.toSeq), messages: num(x.messages) };
		}),
		unread: { afterSeq: num(r.unreadAfterSeq), beforeSeq: num(r.unreadBeforeSeq) },
		wasUnread: { afterSeq: num(r.wasUnreadAfterSeq), beforeSeq: num(r.wasUnreadBeforeSeq) },
		private: r.private === true,
		peerUserId: num(r.peerUserId),
		profiles: list(r.profiles).map((p) => {
			const x = rec(p);
			return {
				userId: num(x.userId),
				displayName: str(x.displayName),
				addressForm: str(x.addressForm),
				role: fromWire(ROLE_WIRE, x.role),
				department: str(x.department),
				projects: strings(x.projects),
				notes: str(x.notes),
				aiSummary: str(x.aiSummary),
				aiTopics: strings(x.aiTopics),
			};
		}),
		openItems: list(r.openItems).map(itemOf),
		closedItems: list(r.closedItems).map(itemOf),
		people: list(r.people)
			.map((p) => {
				const x = rec(p);
				return { userId: num(x.userId), name: str(x.name), inChat: x.inChat === true };
			})
			.filter((p) => p.userId > 0 && p.name !== ""),
		marksKey: r.nameMarks === true && isMarksKey(str(r.nameMarksKey)) ? str(r.nameMarksKey) : "",
		voiceExamples: list(r.voiceExamples).map((v) => ({ draft: str(rec(v).draft), sent: str(rec(v).sent) })),
		inboxLevel: str(r.inboxLevel).replace(/^INBOX_LEVEL_/, "").replace("UNSPECIFIED", "").toLowerCase(),
		opus: r.opus === true,
		runsLeft: num(r.runsLeft),
		opusRunsLeft: num(r.opusRunsLeft),
		instructions: str(r.instructions),
	};
}

export async function beginChatAnalysis(secret: string, chatId: number, deep: boolean): Promise<BeginAnalysis> {
	return beginOf(await call<unknown>("BeginChatAnalysis", { chatId, deep, nameMarks: true, spans: true }, secret));
}

export interface PutAnalysis {
	runId: number;
	chatId: number;
	throughSeq: number;
	model: string;
	resultJson: string;
	durationMs: number;
	profileUpdates: { userId: number; aiSummary: string; aiTopics: string[] }[];
	openItems: { userId: number; text: string; direction: OpenItemDirection; dueAt: number }[];
}

/** The body of PutChatAnalysis as it is sent. */
export function putBody(put: PutAnalysis): Record<string, unknown> {
	return {
		runId: put.runId,
		chatId: put.chatId,
		throughSeq: put.throughSeq,
		model: put.model,
		resultJson: put.resultJson,
		durationMs: put.durationMs,
		profileUpdates: put.profileUpdates,
		openItems: put.openItems.map((i) => ({ userId: i.userId, text: i.text, direction: DIRECTION_WIRE[i.direction], dueAt: i.dueAt })),
	};
}

/** Stores a run's result; the stored analysis id, 0 when a newer one was stored already. */
export async function putChatAnalysis(secret: string, put: PutAnalysis): Promise<number> {
	const r = rec(await call<unknown>("PutChatAnalysis", putBody(put), secret));
	return r.stored === true ? num(r.analysisId) : 0;
}

/** Stores the roles guessed for candidates; how many the server kept. */
export async function putContactSuggestions(secret: string, suggestions: { userId: number; role: ContactRole }[]): Promise<number> {
	const r = rec(await call<unknown>("PutContactSuggestions", { suggestions: suggestions.map((s) => ({ userId: s.userId, role: ROLE_WIRE[s.role] })) }, secret));
	return num(r.stored);
}
