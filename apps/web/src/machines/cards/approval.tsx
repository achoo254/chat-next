// A tool waiting for the user's permission: Allow, Allow for the session (not
// for a sensitive path, nor when the AI cannot remember it), Deny and tell
// the AI what to do instead, Deny. In a session the card sits above the
// composer and answers keys 1, 2, 3 and Esc. The answer names the revision
// the user saw, so a prompt that changed meanwhile is refused instead of
// answered blindly. An answered prompt shows in its tool's row
// (tool-run.tsx); one without a shown tool stays as a short line. A tool
// that acts as the user (ApprovalItem.write: a message into a chat, a
// Localman request, a tunnel) is worded here in the user's language, the
// chat named as this device knows it; older machines send only English. A
// change to the Knowledge Base shows exactly what changes (the document, the
// tag it gets, its new tags, the text) and is never allowed for the session:
// the machine asks for each one.
import { useCallback, useContext, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { PlainTextBox, type PlainTextBoxHandle } from "../../components/plain-text-box.tsx";
import { Decision, PromptState, ToolKind, type ApprovalFile, type ApprovalHeader, type ApprovalItem, type ApprovalWrite } from "@achoo254/chat-proto/remote/remote";
import { Icon } from "../../components/screen-icons.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { formatBytes } from "../../messaging/media/media-format.ts";
import { isSavedChat } from "../../messaging/data/format.ts";
import { ServicesContext } from "../../messaging/data/services.tsx";
import type { MachinesCopy } from "../copy-vi.ts";
import { MachineIcon, type MachineIconName } from "../machine-icons.tsx";
import { errorText } from "../use-machines.ts";
import { useMachinesCopy } from "../use-machines-copy.ts";
import { kbTarget } from "./kb-answer.ts";
import { KbAnchor } from "./kb-sources.tsx";

/** The Knowledge Base's tools that change it: the machine asks for every call, so none is allowed for the session. */
const KB_WRITES = new Set(["kb_save_note", "kb_update_note", "kb_save_message", "kb_set_tags", "kb_trash", "kb_restore", "kb_memory_apply"]);

/** The tool (as tunelo's MCP serves it, without a client's prefix) changes the Knowledge Base. */
export function isKbWrite(tool: string): boolean {
	return KB_WRITES.has(tool) || tool === "kb_remember";
}

export function toolIcon(kind: ToolKind): MachineIconName {
	switch (kind) {
		case ToolKind.SHELL:
			return "terminal";
		case ToolKind.EDIT:
			return "pencil";
		case ToolKind.READ:
		case ToolKind.SEARCH:
			return "list";
		case ToolKind.WEB:
			return "globe";
		case ToolKind.MCP:
			return "plug";
		case ToolKind.SUBAGENT:
			return "cpu";
		default:
			return "chevron-right";
	}
}

function askTitle(t: MachinesCopy, approval: ApprovalItem): string {
	switch (approval.kind) {
		case ToolKind.SHELL:
			return t.approval.shell;
		case ToolKind.EDIT:
			return t.approval.edit;
		case ToolKind.READ:
		case ToolKind.SEARCH:
			return t.approval.read;
		case ToolKind.WEB:
			return t.approval.web;
		default:
			return t.approval.other(approval.name);
	}
}

/** The arguments the AI called the tool with (the card's JSON input); empty when unreadable. */
function inputArgs(input: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(input);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** An id argument as text ("" when absent). */
function idArg(value: unknown): string {
	return typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? String(value) : "";
}

/** A write that names a chat: one of Chat's tools, or a chat message saved to the Knowledge Base. */
function namesChat(write: ApprovalWrite): boolean {
	return write.tool.startsWith("chat_") || write.tool === "kb_save_message";
}

/** The chat a chat write goes to: `write.chat_id`, or for tools the machine does not describe, the call's own argument. */
export function writeChatId(write: ApprovalWrite, input: string): number {
	if (write.chatId !== 0n) return Number(write.chatId);
	const args = inputArgs(input);
	const id = idArg(write.tool === "chat_forward_messages" ? args.to_chat_id : args.chat_id);
	return id === "" ? 0 : Number(id);
}

/**
 * The card's words for a tool that acts as the user: `summary` in place of the machine's (null: keep the
 * machine's), `reason` always. `knownTitle`: the chat's name as this device shows it ("" when unknown);
 * `input`: the call's JSON arguments, for the tools the machine does not describe.
 */
export function writeWords(t: MachinesCopy, write: ApprovalWrite, knownTitle: string, input = ""): { summary: string | null; reason: string } {
	const w = t.approval.write;
	const more = write.textLength > [...write.text].length ? w.more(write.textLength) : "";
	const text = write.text === "" ? "" : `${write.text}${more}`;
	const title = knownTitle !== "" ? knownTitle : write.chatTitle;
	const args = inputArgs(input);
	// A chat this device knows by name, else the machine's name for it, else its id.
	const to = (): string => {
		if (title !== "") return w.to(title, write.chatMembers);
		const id = writeChatId(write, input);
		return w.toChat(id === 0 ? "?" : String(id));
	};
	switch (write.tool) {
		case "chat_send_message":
			return { summary: title !== "" ? w.send(title, write.chatMembers, text) : w.sendChat(String(write.chatId), text), reason: w.reason };
		case "chat_send_file": {
			// A machine that lists no files (older tunelo) keeps its own line.
			const count = Array.isArray(write.files) ? write.files.length : 0;
			return { summary: count > 0 ? w.sendFiles(count, to(), text) : null, reason: w.reason };
		}
		case "chat_send_media": {
			const media = Array.isArray(args.media_ids) ? args.media_ids.length : 0;
			return { summary: media > 0 ? w.sendMedia(media, to()) : w.sendMediaAny(to()), reason: w.reason };
		}
		case "chat_forward_messages":
			return { summary: w.forward(to()), reason: w.reason };
		case "chat_start_private_chat":
			return { summary: w.startPrivate(idArg(args.user_id) || "?"), reason: w.reason };
		case "localman_send_request":
			return { summary: `${write.method} ${write.url}`, reason: w.reason };
		case "localman_create_collection_node": {
			// A machine before these fields names no collection: its own line stays.
			const collection = writeCollection(write);
			const title = typeof write.title === "string" ? write.title : "";
			return { summary: collection === "" || title === "" ? null : w.lmSave(title, collection, write.method, write.url), reason: w.reason };
		}
		case "kb_save_note": {
			// A machine before these fields sends no title: its own line stays.
			const note = kbNote(t, write);
			return { summary: note === null ? null : w.kbSave(note.title, note.tag, note.isPrivate), reason: w.kbReason };
		}
		case "kb_update_note": {
			const note = kbNote(t, write);
			const mode = typeof args.mode === "string" ? args.mode : "";
			return { summary: note === null ? null : w.kbUpdate(note.title, note.isPrivate, mode), reason: w.kbReason };
		}
		case "kb_remember": {
			const topic = typeof write.title === "string" ? write.title : "";
			return { summary: topic === "" ? null : w.kbRemember(topic, text), reason: w.kbReason };
		}
		case "kb_save_message": {
			const into = args.scope === "library" ? w.kbTheLibrary : w.kbOwnSpace;
			return { summary: w.kbSaveMessage(args.file === true, to(), idArg(args.seq) || "?", into, kbWriteTag(write)), reason: w.kbReason };
		}
		case "kb_set_tags":
			return { summary: w.kbSetTags(kbDocName(write, args), kbTags(args).join(", ")), reason: w.kbReason };
		case "kb_trash":
			return { summary: w.kbTrash(kbDocName(write, args)), reason: w.kbReason };
		case "kb_restore":
			return { summary: w.kbRestore(kbDocName(write, args)), reason: w.kbReason };
		case "kb_memory_apply": {
			// A machine that does not list the changes keeps its own line.
			const check = memoryCheck(write);
			return { summary: check === null ? null : w.kbMemoryCheck(check.length), reason: w.kbReason };
		}
		case "chat_search_sessions":
			return { summary: text === "" ? null : w.searchSessions(text), reason: w.reason };
		default:
			return { summary: null, reason: w.reason };
	}
}

/**
 * A note kb_save_note saves or kb_update_note changes, as the card shows it; null from a machine that does not
 * describe it. A new note may get a tag (`tag` "" when none); an update keeps its tags, and its title is the new
 * one, "" when it keeps its own.
 */
export function kbNote(t: MachinesCopy, write: ApprovalWrite): { title: string; tag: string; isPrivate: boolean; excerpt: string } | null {
	const title = typeof write.title === "string" ? write.title : "";
	const w = t.approval.write;
	let tag = "";
	if (write.tool === "kb_save_note") {
		if (title === "") return null;
		tag = kbWriteTag(write);
	} else if (write.tool !== "kb_update_note" || (title === "" && write.text === "" && write.visibility !== "private")) {
		// An update card from a machine before these fields says nothing of the note: its own line stays.
		return null;
	}
	const more = write.textLength > [...write.text].length ? w.more(write.textLength) : "";
	return { title, tag, isPrivate: write.visibility === "private", excerpt: write.text === "" ? "" : `${write.text}${more}` };
}

/** The document a Knowledge Base change acts on: its title as the machine read it, else the id of the call. */
function kbDocName(write: ApprovalWrite, args: Record<string, unknown>): string {
	const title = typeof write.title === "string" ? write.title : "";
	return title !== "" ? title : typeof args.id === "string" && args.id !== "" ? args.id : "?";
}

/** The whole new set of tags of a kb_set_tags call. */
function kbTags(args: Record<string, unknown>): string[] {
	return Array.isArray(args.tags) ? args.tags.filter((tag): tag is string => typeof tag === "string") : [];
}

/**
 * What a Knowledge Base change other than a note's acts on: the document (opened in the app), the tag a saved
 * message gets, a document's new tags, the message saved and the start of its text.
 */
function KbChangeDetails({ t, write, input }: { t: MachinesCopy; write: ApprovalWrite; input: string }) {
	const w = t.approval.write;
	const args = inputArgs(input);
	const doc = typeof write.title === "string" ? write.title : "";
	const link = kbTarget(typeof write.url === "string" ? write.url : "");
	const tag = kbWriteTag(write);
	const tags = write.tool === "kb_set_tags" ? kbTags(args) : null;
	const message = write.tool === "kb_save_message";
	const excerpt = write.text === "" || tags !== null ? "" : `${write.text}${write.textLength > [...write.text].length ? w.more(write.textLength) : ""}`;
	return (
		<dl className="mx-kb-note">
			{!message && (doc !== "" || link !== null) && (
				<div>
					<dt>{w.kbDocument}</dt>
					<dd>
						{doc}
						{link !== null && link.inApp && (
							<>
								{doc !== "" && " · "}
								<KbAnchor target={link}>{w.kbOpen}</KbAnchor>
							</>
						)}
					</dd>
				</div>
			)}
			{message && doc !== "" && (
				<div>
					<dt>{w.kbTitle}</dt>
					<dd>{doc}</dd>
				</div>
			)}
			{tag !== "" && (
				<div>
					<dt>{w.kbTag}</dt>
					<dd>{tag}</dd>
				</div>
			)}
			{tags !== null && (
				<div>
					<dt>{w.kbTags}</dt>
					<dd>{tags.length > 0 ? tags.join(", ") : w.kbNoTags}</dd>
				</div>
			)}
			{excerpt !== "" && (
				<div>
					<dt>{message ? w.kbMessage : w.kbExcerpt}</dt>
					<dd className="mx-pre">{excerpt}</dd>
				</div>
			)}
		</dl>
	);
}

/** A line of a memory topic as the memory check's card shows it (its date leads its text). */
interface MemoryCheckLine {
	readonly line: number;
	readonly text: string;
}

/** One change of the memory check, as the machine lists it (apps/agent/src/mcp/kb-memory-card.ts). */
export interface MemoryCheckChange {
	readonly kind: string;
	readonly topic: string;
	readonly lines: readonly MemoryCheckLine[];
	readonly after: string;
	readonly sourceTopic: string;
	/** set_scope: the topic's new scope; both "" when it becomes true everywhere. */
	readonly scope: { readonly repo: string; readonly machine: string };
	readonly reason: string;
	readonly evidence: readonly (MemoryCheckLine & { readonly topic: string })[];
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const lineOf = (v: unknown): MemoryCheckLine & { topic: string } => {
	const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
	return { line: typeof o.line === "number" ? o.line : 0, text: str(o.text), topic: str(o.topic) };
};

const scopeOf = (v: unknown): MemoryCheckChange["scope"] => {
	const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
	return { repo: str(o.repo), machine: str(o.machine) };
};

/** The changes a kb_memory_apply card lists (JSON in `text`); null when the machine sent none or another shape. */
export function memoryCheck(write: ApprovalWrite): MemoryCheckChange[] | null {
	if (write.tool !== "kb_memory_apply" || write.text === "") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(write.text);
	} catch {
		return null;
	}
	const changes = typeof parsed === "object" && parsed !== null ? (parsed as { changes?: unknown }).changes : undefined;
	if (!Array.isArray(changes) || changes.length === 0) return null;
	return changes.map((c: unknown) => {
		const o = typeof c === "object" && c !== null ? (c as Record<string, unknown>) : {};
		return {
			kind: str(o.kind),
			topic: str(o.topic),
			lines: Array.isArray(o.lines) ? o.lines.map(lineOf) : [],
			after: str(o.after),
			sourceTopic: str(o.sourceTopic),
			scope: scopeOf(o.scope),
			reason: str(o.reason),
			evidence: Array.isArray(o.evidence) ? o.evidence.map(lineOf) : [],
		};
	});
}

/** Every change of a memory check: its kind, topic, the lines before and what stays after, why, and the lines it cites. */
function MemoryCheckDetails({ t, changes }: { t: MachinesCopy; changes: readonly MemoryCheckChange[] }) {
	const w = t.approval.write;
	return (
		<ol className="mx-memory-check">
			{changes.map((c, i) => (
				<li key={i}>
					<dl className="mx-kb-note">
						<div>
							<dt>{Object.hasOwn(w.kbMemoryKinds, c.kind) ? w.kbMemoryKinds[c.kind] : c.kind}</dt>
							<dd>{c.kind === "merge_topics" ? w.kbMemoryMergeFrom(c.sourceTopic, c.topic) : `${w.kbMemoryTopic}: «${c.topic}»`}</dd>
						</div>
						{c.lines.length > 0 && (
							<div>
								<dt>{w.kbMemoryBefore}</dt>
								<dd className="mx-pre">{c.lines.map((l) => `${w.kbMemoryLine(l.line)}: ${l.text}`).join("\n")}</dd>
							</div>
						)}
						{c.kind === "set_scope" && (
							<div>
								<dt>{w.kbMemoryScope}</dt>
								<dd>{w.kbMemoryScopeOf(c.scope.repo, c.scope.machine)}</dd>
							</div>
						)}
						{c.kind !== "merge_topics" && c.kind !== "mark_outdated" && c.kind !== "set_scope" && (
							<div>
								<dt>{w.kbMemoryAfter}</dt>
								<dd className="mx-pre">{c.after !== "" ? c.after : w.kbMemoryRemoved}</dd>
							</div>
						)}
						<div>
							<dt>{w.kbMemoryReason}</dt>
							<dd>{c.reason}</dd>
						</div>
						{c.evidence.length > 0 && (
							<div>
								<dt>{w.kbMemoryEvidence}</dt>
								<dd className="mx-pre">{c.evidence.map((e) => `${e.topic !== "" ? `«${e.topic}» ` : ""}${w.kbMemoryLine(e.line)}: ${e.text}`).join("\n")}</dd>
							</div>
						)}
					</dl>
				</li>
			))}
		</ol>
	);
}

/**
 * The tag a Knowledge Base write gives the new document: the machine sends it as the collection name (collections
 * became tags). A machine from before sends the collection's name, its id, or a note's Space slug: shown as given.
 */
function kbWriteTag(write: ApprovalWrite): string {
	return writeCollection(write) || (typeof write.space === "string" ? write.space : "");
}

/** The collection a saved request or a Knowledge Base change goes to: its name, else its id; "" from a machine that does not say. */
function writeCollection(write: ApprovalWrite): string {
	const name = typeof write.collectionName === "string" ? write.collectionName : "";
	const id = typeof write.collectionId === "string" ? write.collectionId : "";
	return name !== "" ? name : id;
}

/** A header as the card lists it: a credential's value never shows. */
export function headerLine(header: Pick<ApprovalHeader, "name" | "value" | "masked">): string {
	return `${header.name}: ${header.masked ? "••••" : header.value}`;
}

/** A Localman request the card sends or saves: where it runs, the collection, the headers and the start of its body. */
function LocalmanDetails({ t, write }: { t: MachinesCopy; write: ApprovalWrite }) {
	const w = t.approval.write;
	// Items built by hand (tests, older journals) may lack the lists.
	const headers: readonly ApprovalHeader[] = Array.isArray(write.headers) ? write.headers : [];
	const save = write.tool === "localman_create_collection_node";
	const collection = save ? writeCollection(write) : "";
	const body = write.tool === "localman_send_request" && write.text !== "" ? `${write.text}${write.textLength > [...write.text].length ? w.more(write.textLength) : ""}` : "";
	const local = write.tool === "localman_send_request" && write.reachesLocal === true;
	if (!local && headers.length === 0 && body === "" && collection === "") return null;
	return (
		<div className="mx-lm-write">
			{local && <span className="mx-tag warn mx-lm-local">{w.lmLocal}</span>}
			<dl className="mx-kb-note">
				{collection !== "" && (
					<div>
						<dt>{w.lmCollection}</dt>
						<dd>{collection}</dd>
					</div>
				)}
				{save && typeof write.title === "string" && write.title !== "" && (
					<div>
						<dt>{w.lmName}</dt>
						<dd>{write.title}</dd>
					</div>
				)}
				{headers.length > 0 && (
					<div>
						<dt>{w.lmHeaders}</dt>
						<dd>
							<ul className="mx-lm-write-headers">
								{headers.map((h, i) => (
									<li key={`${i}:${h.name}`} className="mono">
										{headerLine(h)}
									</li>
								))}
							</ul>
						</dd>
					</div>
				)}
				{body !== "" && (
					<div>
						<dt>{w.lmBody}</dt>
						<dd className="mx-pre">{body}</dd>
					</div>
				)}
			</dl>
		</div>
	);
}

/** The note a kb_save_note card saves (or a kb_update_note card changes): title, its tag, who reads it and the start of its text. */
function KbNoteDetails({ t, write }: { t: MachinesCopy; write: ApprovalWrite }) {
	const note = kbNote(t, write);
	if (note === null) return null;
	const w = t.approval.write;
	// kb_update_note: the note that changes, opened in the app.
	const link = kbTarget(typeof write.url === "string" ? write.url : "");
	return (
		<dl className="mx-kb-note">
			{note.title !== "" && (
				<div>
					<dt>{w.kbTitle}</dt>
					<dd>
						{note.title}
						{link !== null && link.inApp && (
							<>
								{" · "}
								<KbAnchor target={link}>{w.kbOpen}</KbAnchor>
							</>
						)}
					</dd>
				</div>
			)}
			{note.tag !== "" && (
				<div>
					<dt>{w.kbTag}</dt>
					<dd>{note.tag}</dd>
				</div>
			)}
			{note.isPrivate && (
				<div>
					<dt>{w.kbVisibility}</dt>
					<dd>{w.kbPrivate}</dd>
				</div>
			)}
			{note.excerpt !== "" && (
				<div>
					<dt>{w.kbExcerpt}</dt>
					<dd className="mx-pre">{note.excerpt}</dd>
				</div>
			)}
		</dl>
	);
}

/** The machine's English reason a file will not be sent, in the user's language (an unknown one as it came). */
export function fileProblem(t: MachinesCopy, problem: string): string {
	return t.approval.write.problems[problem] ?? problem;
}

/** A photo's preview as a page address while the row shows (freed after); null for no preview. */
function usePreviewUrl(file: ApprovalFile): string | null {
	const { preview, mime } = file;
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		if (preview.length === 0 || typeof URL.createObjectURL !== "function") return;
		const made = URL.createObjectURL(new Blob([new Uint8Array(preview)], { type: mime }));
		// The address is an external resource made for this row: set once made, freed when the row goes.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setUrl(made);
		return () => {
			URL.revokeObjectURL(made);
			setUrl(null);
		};
	}, [preview, mime]);
	return url;
}

function FileRow({ file, t }: { file: ApprovalFile; t: MachinesCopy }) {
	const { locale } = useI18n();
	const url = usePreviewUrl(file);
	const problem = file.problem === "" ? "" : fileProblem(t, file.problem);
	return (
		<li className={problem === "" ? "mx-send-file" : "mx-send-file bad"}>
			{url !== null ? <img src={url} alt={file.name} /> : <Icon name="file" />}
			<span className="nm" title={file.name}>
				{file.name}
			</span>
			{problem === "" ? (
				<span className="muted">{formatBytes(Number(file.size), locale)}</span>
			) : (
				<span className="mx-send-problem" role="alert">
					{t.approval.write.cannotSend}: {problem}
				</span>
			)}
		</li>
	);
}

/** The machine's files a chat_send_file card sends, one row each. */
function SendFiles({ files, t }: { files: readonly ApprovalFile[]; t: MachinesCopy }) {
	if (files.length === 0) return null;
	return (
		<ul className="mx-send-files" aria-label={t.approval.write.files}>
			{files.map((file, i) => (
				<FileRow key={`${i}:${file.name}`} file={file} t={t} />
			))}
		</ul>
	);
}

/**
 * The name of chat `chatId` as the chat list shows it (a group's title, the other person's name, `saved` for the
 * user's chat with themselves); "" when this device does not know it.
 */
function useKnownChatTitle(chatId: number, saved: string): string {
	// The AI Agent screens live inside the Chat app's services; a card drawn alone (tests) knows no chat.
	const services = useContext(ServicesContext);
	const store = services?.store ?? null;
	const subscribe = useCallback((listener: () => void) => (store === null || chatId === 0 ? () => undefined : store.subscribe(`dialog:${chatId}`, listener)), [store, chatId]);
	return useSyncExternalStore(subscribe, () => {
		const view = store === null || chatId === 0 ? undefined : store.dialog(chatId);
		if (view === undefined || view.chat === null) return "";
		if (isSavedChat(view.chat, view.peer)) return saved;
		return view.chat.type === "private" ? (view.peer?.name ?? "") : view.chat.title;
	});
}

/**
 * The chat's name for the card: as this device knows it, else the machine's. A one-to-one chat the machine names
 * after the user is the user's chat with themselves (Chat names it after the other person, here the user).
 */
function chatTitleFor(t: MachinesCopy, write: ApprovalWrite, known: string, selfName: string): string {
	if (known !== "") return known;
	const named = typeof write.chatTitle === "string" ? write.chatTitle : "";
	return named !== "" && named === selfName && write.chatMembers === 0 ? t.approval.write.savedChat : "";
}

/** The summary and reason the card shows: the machine's, or for a tool acting as the user, worded here. */
function useApprovalWords(t: MachinesCopy, approval: ApprovalItem): { summary: string; reason: string } {
	// Items built by hand (tests, older journals) may lack the field.
	const write: ApprovalWrite | undefined = approval.write;
	const input = typeof approval.input === "string" ? approval.input : "";
	const known = useKnownChatTitle(write === undefined || !namesChat(write) ? 0 : writeChatId(write, input), t.approval.write.savedChat);
	const services = useContext(ServicesContext);
	// Only a tool naming a chat names the user (their own Saved Messages); other cards, and items built by hand, never read it.
	const selfName = write !== undefined && namesChat(write) ? (services?.self.name ?? "") : "";
	if (write === undefined) return { summary: approval.summary, reason: approval.reason };
	const words = writeWords(t, write, chatTitleFor(t, write, known, selfName), input);
	return { summary: words.summary ?? approval.summary, reason: words.reason };
}

/** What became of an answered (or expired, cancelled) prompt. */
export function approvalOutcome(t: MachinesCopy, approval: ApprovalItem): string {
	switch (approval.state) {
		case PromptState.ANSWERED:
			if (approval.decision === Decision.DENY) return approval.denyMessage === "" ? t.approval.denied : `${t.approval.denied}: “${approval.denyMessage}”`;
			return approval.decision === Decision.ALLOW_SESSION ? t.approval.allowedSession : t.approval.allowed;
		case PromptState.EXPIRED:
			return t.approval.expired;
		default:
			return t.approval.cancelled;
	}
}

/** At most this long, as the machine accepts it. */
export const DENY_MESSAGE_MAX = 4000;

interface ApprovalCardProps {
	approval: ApprovalItem;
	ai: string;
	/** The AI can remember "allow for the session" (capabilities.session_allow). */
	sessionAllow: boolean;
	/** `message`: with a denial, what the AI should do instead. */
	onDecide: (decision: Decision, message?: string) => Promise<void>;
	/** Shorter form for the board's tiles: Allow and Deny only. */
	compact?: boolean;
	/** Answer keys 1, 2, 3 and Esc (the card above a session's composer). */
	hotkeys?: boolean;
}

/** A key press belongs to the page, not to text being typed (an empty composer counts as not typing). */
export function freeForHotkey(event: KeyboardEvent): boolean {
	if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return false;
	if (document.querySelector("dialog[open]") !== null) return false;
	const target = event.target;
	if (!(target instanceof HTMLElement)) return true;
	// A part of the screen with keys of its own (the workspace panel's tree and buttons) keeps them.
	if (target.closest("[data-own-keys]") !== null) return false;
	if (target.dataset.composer !== undefined) return (target.textContent ?? "") === "";
	return !(target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement);
}

export function ApprovalCard({ approval, ai, sessionAllow, onDecide, compact = false, hotkeys = false }: ApprovalCardProps) {
	const t = useMachinesCopy();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [telling, setTelling] = useState(false);
	const [message, setMessage] = useState("");
	const field = useRef<PlainTextBoxHandle>(null);
	const pending = approval.state === PromptState.PENDING;
	const words = useApprovalWords(t, approval);
	// Asking macOS for a protected folder is never allowed for the session, nor a change to the Knowledge Base (each one is asked).
	const kbChange = approval.write !== undefined && isKbWrite(approval.write.tool);
	const canSession = !approval.sensitive && sessionAllow && !compact && !approval.macFolder && !kbChange;
	const decide = (decision: Decision, note?: string) => {
		if (busy) return;
		setBusy(true);
		setError("");
		onDecide(decision, note).then(
			() => setBusy(false),
			(err: unknown) => {
				setBusy(false);
				setError(errorText(t, err, ai));
			},
		);
	};
	const tell = () => {
		setTelling(true);
		queueMicrotask(() => field.current?.focus());
	};
	const sendTell = () => {
		const note = message.trim();
		if (note === "") return;
		decide(Decision.DENY, note.slice(0, DENY_MESSAGE_MAX));
	};
	const onKey = useEffectEvent((event: KeyboardEvent) => {
		if (!pending || busy || telling || !freeForHotkey(event)) return;
		const key = event.key;
		if (key === "1") decide(Decision.ALLOW);
		else if (key === "2" && canSession) decide(Decision.ALLOW_SESSION);
		else if (key === "3") tell();
		else if (key === "Escape") decide(Decision.DENY);
		else return;
		event.preventDefault();
	});
	useEffect(() => {
		if (!hotkeys) return;
		const listener = (event: KeyboardEvent) => onKey(event);
		document.addEventListener("keydown", listener);
		return () => document.removeEventListener("keydown", listener);
	}, [hotkeys]);
	if (!pending) {
		return (
			<div className="mx-done-line">
				<MachineIcon name={toolIcon(approval.kind)} small />
				<span className="mono">{words.summary || approval.name}</span>
				<span className="muted">· {approvalOutcome(t, approval)}</span>
			</div>
		);
	}
	const key = (k: string) =>
		hotkeys ? (
			<kbd className="mx-kbd" aria-hidden="true">
				{k}
			</kbd>
		) : null;
	return (
		<div className={approval.sensitive ? "mx-action sensitive" : "mx-action"} role="group" aria-label={t.approval.label(ai)}>
			<h4>
				<MachineIcon name={toolIcon(approval.kind)} />
				<span>{askTitle(t, approval)}</span>
				{approval.sensitive && <span className="mx-tag danger">{t.approval.sensitive}</span>}
			</h4>
			{words.summary !== "" && <pre className="mx-pre">{words.summary}</pre>}
			{approval.write?.tool === "chat_send_file" && Array.isArray(approval.write.files) && <SendFiles files={approval.write.files} t={t} />}
			{(approval.write?.tool === "kb_save_note" || approval.write?.tool === "kb_update_note") && <KbNoteDetails t={t} write={approval.write} />}
			{approval.write?.tool === "kb_memory_apply" && <MemoryCheckDetails t={t} changes={memoryCheck(approval.write) ?? []} />}
			{approval.write !== undefined && KB_WRITES.has(approval.write.tool) && approval.write.tool !== "kb_save_note" && approval.write.tool !== "kb_update_note" && approval.write.tool !== "kb_memory_apply" && (
				<KbChangeDetails t={t} write={approval.write} input={typeof approval.input === "string" ? approval.input : ""} />
			)}
			{(approval.write?.tool === "localman_send_request" || approval.write?.tool === "localman_create_collection_node") && <LocalmanDetails t={t} write={approval.write} />}
			{approval.macFolder ? (
				// Worded here: the machine's English reason says the same.
				<p className="mx-warn mx-reason" data-id="approval-mac-folder">
					{t.approval.macFolder(approval.macFolder)}
				</p>
			) : (
				!compact && words.reason !== "" && <p className="muted mx-reason">{words.reason}</p>
			)}
			{telling ? (
				<div className="mx-tell">
					<PlainTextBox
						id={`tell-${approval.toolId}`}
						ref={field}
						className="mx-field"
						ariaLabel={t.agent.dock.tellLabel(ai)}
						maxLength={DENY_MESSAGE_MAX}
						placeholder={t.agent.dock.tellPlaceholder(ai)}
						value={message}
						disabled={busy}
						onValueChange={setMessage}
						onKeyDown={(event) => {
							// The box never hands over keys an IME is composing with.
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								setTelling(false);
							} else if (event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								sendTell();
							}
						}}
					/>
					<div className="acts">
						<button type="button" className="btn btn-primary btn-sm" disabled={busy || message.trim() === ""} onClick={sendTell}>
							{t.agent.dock.tellSend}
						</button>
						<button type="button" className="btn btn-sm" disabled={busy} onClick={() => setTelling(false)}>
							{t.agent.dock.cancel}
						</button>
					</div>
				</div>
			) : (
				<div className="acts">
					<button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => decide(Decision.ALLOW)}>
						{key("1")}
						{t.approval.allow}
					</button>
					{canSession && (
						<button type="button" className="btn btn-sm" disabled={busy} onClick={() => decide(Decision.ALLOW_SESSION)}>
							{key("2")}
							{t.approval.allowSession}
						</button>
					)}
					{!compact && (
						<button type="button" className="btn btn-sm" disabled={busy} onClick={tell}>
							{key("3")}
							{t.agent.dock.denyTell(ai)}
						</button>
					)}
					<button type="button" className="btn btn-sm danger-outline" disabled={busy} onClick={() => decide(Decision.DENY)}>
						{key("Esc")}
						{t.approval.deny}
					</button>
				</div>
			)}
			{error !== "" && (
				<p className="mx-error" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}
