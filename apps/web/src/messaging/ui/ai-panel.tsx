// The AI panel of a conversation: the chat's own AI Agent session on one of
// the user's machines (machine B), beside the conversation. On a computer it
// is a column on the right whose width the user drags (kept on this device);
// below 1100px it lays over the conversation; on a phone it is a sheet from
// the bottom, near full height, its header and composer fixed. «Hỏi AI» on a
// message opens it about that message (sender, time, text and seq) with
// quick questions; "/ai …" in the chat's composer sends the question here.
// The message asked about stays a card above the conversation until a
// question goes with it; another «Hỏi AI» takes its place. Only the session's
// conversation and composer show here: «Phiên mới» (or "/clear") puts the
// session away and the next question opens the chat's next one, and the full
// session (terminal, observing) opens in AI Agent.
// Each of the AI's replies can go into the chat's composer («Đưa vào ô soạn
// tin»), replying to the message asked about: the user sends it. Nothing
// here posts in the chat; the AI posts only through its own tool, which asks
// the user to approve each message on the machine's side.
// Before the chat has a session, «Ghi nhớ trong phiên này» (on by default,
// kept for this panel only) says whether the AI may use the user's memory in
// the session the next question opens; off, the session opens with
// ChatLink.memory_off and says so while it shows.
// A Telegram chat not hidden from AI also has the reply assistant's bar above
// the conversation (reply-assistant-bar.tsx). It opens the suggestions
// (reply-assistant-card.tsx) in place of the conversation, so the panel never
// has two scrolls and an answer is never pushed out of view; a question sent
// folds them and shows the end of the conversation. Their drafts go into the
// composer the same way as the AI's replies.
import { advisorStore } from "../../advisor/advisor-store.ts";
import { offerContext } from "./reply-repo-context.tsx";
import { Suspense, lazy, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import type { Chat } from "@achoo254/chat-core";
import { Icon } from "../../components/screen-icons.tsx";
import { AiMark } from "../../machines/ai-mark.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { wrapKbDocuments, wrapQuotedMessages, type AskedDoc } from "../../machines/chat-question.ts";
import { useKbAccess } from "../../kb/kb-gate.ts";
import type { SessionEmbed } from "../../machines/session-chat.tsx";
import { Link, paths } from "../../router.tsx";
import { useScreensCopy, type FullCopy } from "../copy/use-screens-copy.ts";
import { clock, fullDate } from "../data/format.ts";
import type { Drafts } from "../data/drafts.ts";
import { replyAssistantClient } from "../data/reply-assistant-client.ts";
import { forgetDraft } from "../data/reply-draft-source.ts";
import { useDialog, useServices } from "../data/services.tsx";
import { DialogHead, Modal, useDomId } from "./parts.tsx";
import { AI_PHONE_QUERY, settleAiRequest, useUi, type AiPanelRequest, type AiQuote, type Ui } from "./ui-context.tsx";
import { requestChatAiForm } from "./chat-ai-form-request.ts";
import { hasLocalmanRequest } from "./ai-localman-hints.ts";
import { draftText } from "./ai-plain-text.ts";
import { useChatAi, withInstructions, type ChatAi } from "./use-chat-ai.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { AGENT_CHAT_ACCESS, versionAtLeast } from "../../machines/agent-version.ts";
import { chatApplied } from "../settings/chat-access-model.ts";
import { useReplyPanel } from "./use-reply-panel.ts";
import { useMachinesCopy } from "../../machines/use-machines-copy.ts";
import "./reply-assistant.css";
import { KbBesideContext } from "../../kb/kb-beside-context.ts";

const AiPanelSession = lazy(() => import("./ai-panel-session.tsx"));
const ReplyAssistantBar = lazy(() => import("./reply-assistant-bar.tsx"));
const ReplyAssistantCard = lazy(() => import("./reply-assistant-card.tsx"));
const KbAskDocs = lazy(() => import("../../kb/kb-ask-docs.tsx"));
// A Knowledge document opened beside the conversation, in place of the session until closed.
const KbBeside = lazy(() => import("../../kb/kb-beside.tsx"));

const WIDTH_KEY = "chat:ai-width";
export const AI_MIN = 320;
export const AI_MAX = 640;
const AI_DEFAULT = 400;
const STEP = 10;

type Chip = "draft" | "summarize" | "translate" | "explain" | "localmanRun" | "localmanSave";
const CHIPS: readonly Chip[] = ["draft", "summarize", "translate", "explain"];
/** Only for a message holding a request (a curl command, a URL or JSON). */
const LOCALMAN_CHIPS: readonly Chip[] = ["localmanRun", "localmanSave"];

let nextFill = 0;

/**
 * Puts the AI's text in the chat's composer: the draft of that chat and
 * topic becomes the text, replying to `replyToSeq` when not 0; an edit in
 * progress ends (the caller asked first). A composer showing that chat takes
 * it at once.
 */
export function putInComposer(drafts: Drafts, ui: Ui, target: { readonly chatId: number; readonly topicId: number; readonly replyToSeq: number }, text: string): void {
	// A reply assistant's draft there gives way to this text (its card remembers the one it puts in).
	forgetDraft(drafts, target.chatId, target.topicId);
	drafts.set(target.chatId, text, target.topicId);
	const intent = ui.intents.cell(target.chatId);
	if (target.replyToSeq !== 0) intent.set({ mode: "reply", seq: target.replyToSeq });
	else if (intent.get()?.mode === "edit") intent.set(null);
	nextFill += 1;
	ui.composerFill.set({ id: nextFill, chatId: target.chatId, topicId: target.topicId });
}

/** The quoted message and a question about it, as the AI reads them. */
export function aboutQuote(copy: FullCopy, quote: AiQuote, locale: string, question: string): string {
	// Several selected messages: each as one quote, in order.
	const one = (q: AiQuote) => copy.aiPanel.quoted(q.sender, `${clock(q.date, locale)} ${fullDate(q.date, locale)}`, q.seq, q.text);
	// In its own tag: the panel's transcript folds it away and shows the question alone.
	const quoted = wrapQuotedMessages(quote.messages === undefined ? one(quote) : quote.messages.map(one).join("\n\n"));
	return question === "" ? quoted : `${quoted}\n\n${question}`;
}

function phoneQuery(): MediaQueryList | null {
	return typeof window.matchMedia === "function" ? window.matchMedia(AI_PHONE_QUERY) : null;
}

function usePhone(): boolean {
	const [phone, setPhone] = useState(() => phoneQuery()?.matches === true);
	useEffect(() => {
		const query = phoneQuery();
		if (query === null) return;
		const update = () => setPhone(query.matches);
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return phone;
}

interface AiPanelProps {
	chat: Chat;
	title: string;
	/** The topic open in the conversation: its composer takes the AI's text. */
	topicId: number;
	/** What opened the panel for this chat; null when it was opened for another chat and stayed open. */
	request: AiPanelRequest | null;
	/** The screen's grid, whose --ai-w sizes the panel's column. */
	app: RefObject<HTMLDivElement | null>;
}

export default function AiPanel({ chat, title, topicId, request, app }: AiPanelProps) {
	const copy = useScreensCopy();
	const ui = useUi();
	const phone = usePhone();
	const id = useDomId("ai-panel");
	const close = () => ui.ai.set(null);
	const body = <PanelBody chat={chat} title={title} topicId={topicId} request={request} phone={phone} titleId={id} onClose={close} />;
	if (phone) {
		return (
			<Modal labelledBy={id} onClose={close} className="ai-sheet">
				{body}
			</Modal>
		);
	}
	return (
		<aside className="ai-panel" aria-labelledby={id}>
			<AiResizer app={app} label={copy.aiPanel.resize} />
			{body}
		</aside>
	);
}

interface PanelBodyProps {
	chat: Chat;
	title: string;
	topicId: number;
	request: AiPanelRequest | null;
	phone: boolean;
	titleId: string;
	onClose: () => void;
}

function PanelBody({ chat, title, topicId, request, phone, titleId, onClose }: PanelBodyProps) {
	const copy = useScreensCopy();
	const { locale } = useI18n();
	const ui = useUi();
	const { drafts, toasts, self, remote, transport } = useServices();
	const replyCopy = useReplyCopy();
	const ai = useChatAi(chat, title, self.id);
	const dialog = useDialog(chat.id)?.dialog;
	const hidden = dialog?.hiddenFromAi === true;
	const reply = useReplyPanel(chat.id, chat.externalApp === "telegram" && !hidden, request !== null && (request.quote !== null || request.ask !== ""));
	const coverId = useDomId("reply-suggestions");
	// Grows with each question sent: the conversation shows its end again.
	const [followKey, setFollowKey] = useState(0);
	/** A question goes to the AI: its answer is what the panel shows. */
	const showConversation = () => {
		reply.fold();
		setFollowKey((n) => n + 1);
	};
	const asked = () => reply.asked(dialog?.topSeq ?? 0);
	// The message asked about, and the one the AI's text replies to once put in the composer.
	const [quote, setQuote] = useState<AiQuote | null>(request?.quote ?? null);
	const [replyTo, setReplyTo] = useState(request?.quote?.seq ?? 0);
	// A question from "/ai …" waits here until the machine can take it; it stays in the box if it never can.
	// Keyed by its request: the same question asked twice is two questions.
	const [waiting, setWaiting] = useState<{ readonly id: number; readonly text: string } | null>(request !== null && request.ask !== "" ? { id: request.id, text: request.ask } : null);
	// A question that could not be sent: back in the box, for the user to send again.
	const [unsent, setUnsent] = useState("");
	/** Counts «Hỏi trên máy» fills, so the same prompt put in twice fills the box again. */
	const [seeded, setSeeded] = useState(0);
	const [seen, setSeen] = useState(request?.id ?? 0);
	if (request !== null && request.id !== seen) {
		setSeen(request.id);
		// Another «Hỏi AI»: its message takes the place of the one asked about before.
		if (request.quote !== null) {
			setQuote(request.quote);
			setReplyTo(request.quote.seq);
		}
		if (request.ask !== "") setWaiting({ id: request.id, text: request.ask });
		if (request.quote !== null || request.ask !== "") reply.fold();
	}
	/** The quote is asked or dropped: gone here, and from the request, so a panel built again does not bring it back. */
	const dropQuote = () => {
		setQuote(null);
		settleAiRequest(ui, seen, { quote: true });
	};
	const [busy, setBusy] = useState(false);
	// Whether the session the next question opens may use the user's memory; only asked before it exists.
	const [remember, setRemember] = useState(true);
	const [statusShown, setStatusShown] = useState(false);
	// The text waiting for «Thay» and the answer its reply's button waits for (true: it went into the composer).
	const [confirm, setConfirm] = useState<{ readonly text: string; readonly reply: number; readonly done: (filled: boolean) => void } | null>(null);
	const machine = ai.target?.entry.ref ?? "";
	const threadId = ai.thread?.id ?? "";
	const withQuote = (question: string) => (quote === null ? question : aboutQuote(copy, quote, locale, question));
	// The Knowledge documents the next question is about go first, as ids and versions only (a command of the AI's stays one).
	const kbAccess = useKbAccess(transport, self.id);
	const [docs, setDocs] = useState<readonly AskedDoc[]>([]);
	// The Knowledge document shown beside the conversation; the session stays underneath.
	const [beside, setBeside] = useState<string | null>(null);
	const withAbout = (question: string) => {
		const about = withQuote(question);
		return docs.length === 0 || question.startsWith("/") ? about : `${wrapKbDocuments(docs)}\n\n${about}`;
	};

	// The user's instructions for the chat, read before each question: another device may have changed them. When they
	// cannot be read now, those read last are used; none was ever read: the question is not sent without them.
	const instructions = useRef<string | null>(null);
	const readInstructions = async (): Promise<string> => {
		try {
			instructions.current = (await replyAssistantClient(transport).chatSettings(chat.id)).instructions;
		} catch (err) {
			if (instructions.current === null) {
				toasts.show(replyCopy.assistant.instructionsUnread);
				throw err;
			}
		}
		return instructions.current;
	};
	/** A question of the open session, after the instructions. A command of the AI's ("/compact") is one only on its own. */
	const told = async (question: string): Promise<string> => (question.startsWith("/") ? question : withInstructions(await readInstructions(), question));

	/** Sends a question: the session's first opens it, the others go to it. */
	const ask = async (question: string): Promise<boolean> => {
		if (ai.status !== "ready" || ai.target === null || question.trim() === "") return false;
		setBusy(true);
		showConversation();
		try {
			if (threadId === "") {
				if ((await ai.start(question, await readInstructions(), !remember)) === null) return false;
			} else await ai.target.link.send(threadId, await told(question));
			asked();
			return true;
		} catch {
			toasts.show(copy.aiPanel.failed);
			return false;
		} finally {
			setBusy(false);
		}
	};

	// "/ai …": sent as soon as the machine can take it; back in the box when it fails.
	// The request being sent: an effect run twice (StrictMode) sends it once.
	const asking = useRef<number | null>(null);
	const sendWaiting = useEffectEvent(async (question: { readonly id: number; readonly text: string }) => {
		if (asking.current === question.id) return;
		asking.current = question.id;
		setWaiting((current) => (current?.id === question.id ? null : current));
		// Asked once: a panel built again for the chat does not ask it again.
		settleAiRequest(ui, question.id, { ask: true });
		const sent = await ask(withAbout(question.text));
		asking.current = null;
		if (sent) {
			dropQuote();
			setDocs([]);
		}
		else setUnsent(question.text);
	});
	// A chat hidden from AI is not asked about at all: the server would refuse the AI every read of it.
	const canAsk = !hidden && ai.status === "ready" && !ai.outdated && ai.provider !== "";
	const [showing, setShowing] = useState(false);
	const showToAi = () => {
		setShowing(true);
		remote.setDialogHiddenFromAi(chat.id, false).then(
			() => {
				setShowing(false);
				toasts.show(copy.info.hiddenFromAiOff);
			},
			() => {
				setShowing(false);
				toasts.show(copy.common.failed);
			},
		);
	};
	useEffect(() => {
		// The question is an external request (the chat's composer): it is sent once, when the machine can take it.
		// One at a time: a question asked while the first one opens the session goes to that session after it.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		if (waiting !== null && canAsk && !busy) void sendWaiting(waiting);
	}, [waiting, canAsk, busy]);

	const chip = (kind: Chip) => {
		if (quote === null) return;
		void ask(aboutQuote(copy, quote, locale, copy.aiPanel.prompt[kind])).then((sent) => {
			if (sent) dropQuote();
		});
	};

	const [starting, setStarting] = useState(false);
	/** «Phiên mới» and "/clear": the session goes to the archive, the next question opens the chat's next one,
	 *  which remembers again unless the user turns that off for it too. */
	const newSession = () => {
		if (starting) return;
		setStarting(true);
		setRemember(true);
		void ai.newSession().then((done) => {
			setStarting(false);
			if (!done) toasts.show(copy.aiPanel.newSessionFailed);
		});
	};

	// The chat gets plain text: its people (Telegram, Zalo) would see the markdown's marks as typed.
	// Resolves true once the text is in the composer (the reply's button says so), false when the user kept their own.
	// `plain`: the text is plain already (a result card's short copy), not the AI's markdown.
	// `reply`: the message the text answers (a reply card's draft names its own).
	const offerText = (markdown: string, plain = false, reply = replyTo): Promise<boolean> => {
		// The reply's draft only (set apart as a quote), not the summary or note around it.
		const text = plain ? markdown : draftText(markdown);
		// An edit in progress is not in the draft: putting the text in would end it, so the user is asked first too.
		const editing = ui.intents.cell(chat.id).get()?.mode === "edit";
		const current = drafts.get(chat.id, topicId);
		if (editing || (current.trim() !== "" && current.trim() !== text.trim())) {
			return new Promise((resolve) => setConfirm({ text, reply, done: resolve }));
		}
		fill(text, reply);
		return Promise.resolve(true);
	};
	const fill = (text: string, reply: number) => {
		putInComposer(drafts, ui, { chatId: chat.id, topicId, replyToSeq: reply }, text);
		// On a phone the sheet covers the conversation: it gives way to the composer, not to the chat's info.
		if (phone) {
			onClose();
			ui.toggleInfo(false);
		}
	};
	const sessionShown = !hidden && ai.status === "ready" && !ai.outdated && threadId !== "";
	// «Hỏi trên máy» on the card: its repository prompt goes in the panel's box (the user reads and sends it), and the
	// conversation shows instead of the card. The AI's answer comes back with «Dùng cho thẻ gợi ý» (onUseForCard).
	const askOnMachine = (prompt: string) => {
		if (sessionShown) advisorStore.fill(machine, threadId, prompt);
		else {
			setUnsent(prompt);
			setSeeded((n) => n + 1);
		}
		if (reply.open) reply.toggle();
	};
	// Only where the box can take it: a session's composer, or the start box free of a question waiting and able to ask.
	const canTakePrompt = sessionShown || (!hidden && canAsk && waiting === null);
	// Kept mounted while folded: it watches the machine's run and the draft waiting in the composer.
	const suggestions = reply.available ? (
		<div id={coverId} className="ra-pane">
			<Suspense fallback={null}>
				<ReplyAssistantCard chat={chat} topicId={topicId} panel={reply} onUseDraft={(text, seq) => offerText(text, true, seq === 0 ? replyTo : seq)} onAskOnMachine={canTakePrompt ? askOnMachine : undefined} />
			</Suspense>
		</div>
	) : null;
	// Asked before the first question only, beside its box: it must be seen whatever shows above.
	const asksToRemember = !hidden && canAsk && ai.thread === null;
	const embed: SessionEmbed = {
		onUseText: offerText,
		...(reply.available
			? {
					onUseForCard: (text: string) => {
						offerContext(chat.id, text);
						if (!reply.open) reply.toggle();
						return Promise.resolve(true);
					},
				}
			: {}),
		compose: (text) => told(withAbout(text)),
		onSending: showConversation,
		onSent: () => {
			asked();
			if (quote !== null) dropQuote();
			setDocs([]);
		},
		onClear: newSession,
		statusShown,
		cover: suggestions,
		covered: reply.open,
		followKey,
	};

	return (
		<KbBesideContext value={setBeside}>
			<header className="ai-head">
				<AiMark name="agent" />
				<h2 id={titleId} title={copy.aiPanel.titleFor(title)}>
					{copy.aiPanel.titleFor(title)}
				</h2>
				<MachinePicker ai={ai} copy={copy} />
				<button
					type="button"
					className="icon-btn"
					aria-label={replyCopy.assistant.open}
					title={replyCopy.assistant.open}
					onClick={() => {
						requestChatAiForm(chat.id);
						ui.toggleInfo(true);
					}}
				>
					<Icon name="settings" />
				</button>
				{sessionShown && (
					<>
						<button type="button" className="icon-btn" aria-pressed={statusShown} aria-label={copy.aiPanel.details} title={copy.aiPanel.details} onClick={() => setStatusShown((v) => !v)}>
							<Icon name="info" />
						</button>
						<button type="button" className="icon-btn" aria-label={copy.aiPanel.newSessionHint} title={copy.aiPanel.newSessionHint} disabled={starting} onClick={newSession}>
							<Icon name="plus" />
						</button>
						<Link to={paths.machineSession(machine, threadId)} className="icon-btn" aria-label={copy.aiPanel.openInAgent} title={copy.aiPanel.openInAgent}>
							<Icon name="external" />
						</Link>
					</>
				)}
				<button type="button" className="icon-btn" aria-label={copy.aiPanel.close} title={copy.aiPanel.close} onClick={onClose}>
					<Icon name="x" />
				</button>
			</header>
			<AccessLabel ai={ai} chatId={BigInt(chat.id)} t={replyCopy} />
			{beside !== null && (
				<Suspense fallback={<div className="ai-loading" aria-busy="true" />}>
					<KbBeside id={beside} onBack={() => setBeside(null)} />
				</Suspense>
			)}
			<div className="ai-main" hidden={beside !== null}>
				{hidden && (
					<div className="banner warn ai-note" role="status">
						<p>{copy.aiPanel.hidden}</p>
						<button type="button" className="btn" disabled={showing} onClick={showToAi}>
							{copy.aiPanel.showToAi}
						</button>
					</div>
				)}
				{quote !== null && <QuoteCard quote={quote} locale={locale} copy={copy} disabled={!canAsk || busy} onChip={chip} onRemove={dropQuote} />}
				{kbAccess.visible && !hidden && (
					<Suspense fallback={null}>
						<KbAskDocs docs={docs} onChange={setDocs} disabled={!canAsk || busy} />
					</Suspense>
				)}
				<div className="ai-body">
					{reply.available && (
						<Suspense fallback={null}>
							<ReplyAssistantBar chat={chat} panel={reply} controls={coverId} />
						</Suspense>
					)}
					{sessionShown ? (
						<>
							<Availability ai={ai} copy={copy} />
							{ai.memoryOff && <MemoryOffNote />}
							<Suspense fallback={<div className="ai-loading" aria-busy="true" />}>
								<AiPanelSession key={`${machine}:${threadId}`} machine={machine} threadId={threadId} embed={embed} />
							</Suspense>
						</>
					) : (
						<>
							<div className="ai-scroll" hidden={reply.open}>
								<Availability ai={ai} copy={copy} />
							</div>
							{suggestions !== null && (
								<div className="ra-pane" hidden={!reply.open}>
									{suggestions}
								</div>
							)}
						</>
					)}
					{asksToRemember && <RememberToggle remember={remember} onChange={setRemember} />}
					{!sessionShown && !hidden && (
						<StartComposer
							key={`${waiting?.id ?? 0}\n${seeded}\n${unsent}`}
							copy={copy}
							initial={waiting?.text ?? unsent}
							disabled={!canAsk}
							busy={busy}
							onSend={async (question) => {
								const sent = await ask(withQuote(question));
								if (sent) dropQuote();
								return sent;
							}}
						/>
					)}
				</div>
			</div>
			{confirm !== null && (
				<ReplaceDialog
					copy={copy}
					onCancel={() => {
						confirm.done(false);
						setConfirm(null);
					}}
					onConfirm={() => {
						fill(confirm.text, confirm.reply);
						confirm.done(true);
						setConfirm(null);
					}}
				/>
			)}
		</KbBesideContext>
	);
}

/** The access the machine gives this panel's session, as it set it (the machine narrows it further where it must). */
function AccessLabel({ ai, chatId, t }: { ai: ChatAi; chatId: bigint; t: ReplyCopy }) {
	const link = ai.target?.link;
	const state = ai.target?.state.chatAccess ?? null;
	const supported = versionAtLeast(ai.target?.state.info?.agentVersion ?? "", AGENT_CHAT_ACCESS);
	useEffect(() => {
		if (link === undefined || !supported) return;
		link.request({ case: "chatAccessGet", value: {} }).catch(() => undefined);
		link.request({ case: "chatInboxList", value: {} }).catch(() => undefined);
	}, [link, supported]);
	if (!supported || state === null || ai.status !== "ready") return null;
	// The machine decides the same way: the chat's own access only narrows it, and a chat it pushes messages into never
	// gets "never ask".
	const pushing = (ai.target?.state.chatInbox ?? []).some((item) => item.chatId === chatId && item.enabled);
	const applied = chatApplied(state, Number(chatId), pushing);
	if (applied === null) return null;
	return (
		<p className="ai-access" title={t.access.stops}>
			{t.access.panel(t.access.scopes[applied.scope].label, t.access.actions[applied.action].label)}
			{applied.own ? ` \u00b7 ${t.access.ownLabel}` : ""}
			{pushing ? ` \u00b7 ${t.access.pushing}` : ""}
		</p>
	);
}

/** The machine the panel uses: a list when there are several. */
function MachinePicker({ ai, copy }: { ai: ChatAi; copy: FullCopy }) {
	if (ai.machines.length < 2 || ai.target === null) return null;
	return (
		<select className="input ai-machine" aria-label={copy.aiPanel.machine} title={ai.target.entry.name} value={ai.target.entry.ref} onChange={(event) => ai.pickMachine(event.target.value)}>
			{ai.machines.map((m) => (
				<option key={m.entry.ref} value={m.entry.ref}>
					{m.entry.name}
				</option>
			))}
		</select>
	);
}

/** The session shown runs with memory off (the machine says so). */
function MemoryOffNote() {
	const t = useMachinesCopy();
	return (
		<div className="banner info ai-note" role="status">
			<p>{t.chatAiMemory.off}</p>
		</div>
	);
}

/** Whether the session the next question opens may use the user's memory. */
function RememberToggle({ remember, onChange }: { remember: boolean; onChange: (remember: boolean) => void }) {
	const t = useMachinesCopy();
	return (
		<label className="muted ai-remember" data-id="ai-panel-remember">
			<input type="checkbox" checked={remember} onChange={(event) => onChange(event.target.checked)} /> {t.chatAiMemory.remember}
		</label>
	);
}

/** Why the panel cannot ask yet, with the way to AI Agent; before the first question, the intro. */
function Availability({ ai, copy }: { ai: ChatAi; copy: FullCopy }) {
	const name = ai.target?.entry.name ?? "";
	let note: { title: string; body?: string } | null = null;
	if (ai.status === "loading") note = { title: copy.aiPanel.loading };
	else if (ai.status === "none") note = { title: copy.aiPanel.noMachine, body: copy.aiPanel.noMachineBody };
	else if (ai.status === "offline") note = { title: copy.aiPanel.offline, body: copy.aiPanel.offlineBody(name) };
	else if (ai.status === "connecting") note = { title: copy.aiPanel.connecting(name) };
	else if (ai.outdated) note = { title: copy.aiPanel.outdated };
	else if (ai.provider === "") note = { title: copy.aiPanel.noAi };
	else if (ai.thread === null) {
		return (
			<div className="ai-intro">
				<p>{copy.aiPanel.intro}</p>
			</div>
		);
	}
	if (note === null) return null;
	const link = ai.status === "none" || ai.status === "offline" || ai.outdated || ai.provider === "";
	return (
		<div className="ai-state" role="status">
			<strong>{note.title}</strong>
			{note.body !== undefined && <span>{note.body}</span>}
			{link && (
				<Link to={paths.machines()} className="btn btn-sm">
					{copy.aiPanel.openAgent}
				</Link>
			)}
		</div>
	);
}

function QuoteCard({ quote, locale, copy, disabled, onChip, onRemove }: { quote: AiQuote; locale: string; copy: FullCopy; disabled: boolean; onChip: (kind: Chip) => void; onRemove: () => void }) {
	return (
		<section className="ai-quote" aria-label={copy.aiPanel.quote}>
			<div className="ai-quote-head">
				<strong>{quote.sender}</strong>
				{quote.messages === undefined && (
					<span className="muted">
						{clock(quote.date, locale)} · #{quote.seq}
					</span>
				)}
				<button type="button" className="icon-btn" aria-label={copy.aiPanel.removeQuote} title={copy.aiPanel.removeQuote} onClick={onRemove}>
					<Icon name="x" small />
				</button>
			</div>
			<blockquote>{quote.text}</blockquote>
			<div className="ai-chips" role="group" aria-label={copy.aiPanel.chips}>
				{(hasLocalmanRequest(quote.text, quote.code) ? [...CHIPS, ...LOCALMAN_CHIPS] : CHIPS).map((kind) => (
					<button key={kind} type="button" className="chip" disabled={disabled} onClick={() => onChip(kind)}>
						{copy.aiPanel.chip[kind]}
					</button>
				))}
			</div>
		</section>
	);
}

/** The box before the chat has a session: its first question opens it. */
function StartComposer({ copy, initial, disabled, busy, onSend }: { copy: FullCopy; initial: string; disabled: boolean; busy: boolean; onSend: (question: string) => Promise<boolean> }) {
	const [text, setText] = useState(initial);
	const submit = async (event?: FormEvent) => {
		event?.preventDefault();
		if (disabled || busy || text.trim() === "") return;
		if (await onSend(text.trim())) setText("");
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void submit();
		}
	};
	return (
		<form className="ai-compose" onSubmit={(event) => void submit(event)}>
			<textarea
				className="input"
				rows={2}
				aria-label={copy.aiPanel.placeholder}
				placeholder={copy.aiPanel.placeholder}
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={onKeyDown}
			/>
			<button type="submit" className="send" aria-label={busy ? copy.aiPanel.sending : copy.aiPanel.send} title={copy.aiPanel.send} disabled={disabled || busy || text.trim() === ""} aria-busy={busy}>
				<Icon name="send" />
			</button>
		</form>
	);
}

function ReplaceDialog({ copy, onCancel, onConfirm }: { copy: FullCopy; onCancel: () => void; onConfirm: () => void }) {
	const id = useDomId("ai-replace");
	return (
		<Modal labelledBy={id} onClose={onCancel} className="narrow">
			<DialogHead id={id} title={copy.aiPanel.replaceTitle} onClose={onCancel} />
			<div className="dlg-body stack">
				<p>{copy.aiPanel.replaceBody}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onCancel}>
					{copy.common.cancel}
				</button>
				<button type="button" className="btn btn-primary" onClick={onConfirm}>
					{copy.aiPanel.replace}
				</button>
			</div>
		</Modal>
	);
}

function storedWidth(): number | null {
	try {
		const value = Number(window.localStorage.getItem(WIDTH_KEY));
		return Number.isFinite(value) && value > 0 ? clampWidth(value) : null;
	} catch {
		return null;
	}
}

function storeWidth(width: number): void {
	try {
		window.localStorage.setItem(WIDTH_KEY, String(width));
	} catch {
		// Storage off: the width lasts until the tab closes.
	}
}

export function clampWidth(width: number): number {
	return Math.round(Math.min(AI_MAX, Math.max(AI_MIN, width)));
}

/**
 * The handle on the panel's left edge (the chat list's handle, mirrored):
 * drag it, or focus it and press ←/→ (Home/End for the limits). The width
 * sets --ai-w on the screen's grid and is kept on this device.
 */
function AiResizer({ app, label }: { app: RefObject<HTMLDivElement | null>; label: string }): ReactNode {
	const [width, setWidth] = useState(() => storedWidth() ?? AI_DEFAULT);
	const [drag, setDrag] = useState<{ right: number; pointer: number } | null>(null);
	useLayoutEffect(() => {
		const element = app.current;
		if (element === null) return;
		element.style.setProperty("--ai-w", `${width}px`);
		// The page's floating parts (Advisor's mascot, advisor.css) keep clear of the panel by its width.
		const root = document.documentElement;
		root.style.setProperty("--ai-panel-w", `${width}px`);
		return () => {
			element.style.removeProperty("--ai-w");
			root.style.removeProperty("--ai-panel-w");
		};
	}, [app, width]);
	const apply = (next: number) => {
		const clamped = clampWidth(next);
		setWidth(clamped);
		storeWidth(clamped);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		// The panel is on the right: ← widens it, → narrows it.
		let next: number | null = null;
		if (event.key === "ArrowLeft") next = width + STEP;
		else if (event.key === "ArrowRight") next = width - STEP;
		else if (event.key === "Home") next = AI_MIN;
		else if (event.key === "End") next = AI_MAX;
		if (next === null) return;
		event.preventDefault();
		apply(next);
	};
	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const panel = event.currentTarget.parentElement;
		if (panel === null) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		setDrag({ right: panel.getBoundingClientRect().right, pointer: event.pointerId });
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (drag === null || drag.pointer !== event.pointerId) return;
		setWidth(clampWidth(drag.right - event.clientX));
	};
	const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
		if (drag?.pointer !== event.pointerId) return;
		setDrag(null);
		storeWidth(width);
	};
	return (
		// A focusable separator with a value is a widget in ARIA 1.2 (window splitter); the plugin treats separator as structure only.
		// eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- see above
		<div
			className="ai-resize"
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			aria-valuemin={AI_MIN}
			aria-valuemax={AI_MAX}
			aria-valuenow={width}
			// eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the window splitter is operated with the keyboard, so it is in the tab order
			tabIndex={0}
			onKeyDown={onKeyDown}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={onPointerUp}
		/>
	);
}
