// One message (mockups/chat.html#message-kinds, #rich-messages,
// #context-menu): sender, forward header, reply quote, formatted text,
// text-only link preview, reactions and the send state of your own messages
// ("Đã gửi", "Đã xem"). Hovering shows quick actions (Thả cảm xúc · Trả lời ·
// Chuyển tiếp · …); a double click replies. Right click, a long press or the
// menu key on a reaction lists who reacted with it. Messages of incoming
// webhooks (mockups/integrations.html#alert-message, #alert-grouping) carry
// the "Tích hợp: <tên>" label, a Firing/Resolved chip when their first line
// starts with one, URL buttons, and "đã cập nhật" when edited in place. Bot
// messages carry callback buttons too (mockups/bots.html#inline-keyboard):
// the pressed one waits for the bot's answer while the others stay usable.
import { Suspense, lazy, memo, useContext, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Chat, MediaKind, PendingMessage, ReactionCount, ReplyQuote as ReplyPart, StoredMessage } from "@achoo254/chat-core";
import { Icon } from "../../components/icon.tsx";
import { preloadable } from "../../components/preload.ts";
import { useI18n } from "../../i18n/i18n.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { isReactionRefused } from "./reaction-refused.ts";
import { clock, integrationTone, isSavedChat, messagePreview, namedUserIds, toneOf } from "../data/format.ts";
import { useChat, useConnection, useHeldMessage, useItem, useServices, useUser } from "../data/services.tsx";
import { LabelledIcon, useContextTrigger, useNameOf } from "./chat-row.tsx";
import { ChatAvatar } from "./parts.tsx";
import { splitAlert } from "./alert-text.ts";
import { pillContent } from "./reaction-pill.ts";
import { linkOpener, mentionsSelf, ownUsernameIn, RichText, type RichContext } from "./rich-text.tsx";
import { bridgeChunk, itemOf, useDeliveryContext } from "./bridge-delivery.tsx";
import { useMemberRank } from "./member-ranks.ts";
import { jumboCount } from "./emoji-text.tsx";
import { useSelection } from "./selection.ts";
import { ChatSearchContext, pointAnchor, useIntent, useUi, type MenuAnchor } from "./ui-context.tsx";
import { albumBox, boxStyle, captionedBox, isGifOrSticker, isVisual, mediaBox } from "../media/box.ts";

// Photos, files, voice and uploads render with the media chunk, loaded the
// first time a chat shows one; until then their box is reserved (box.ts).
const mediaChunk = () => import("../media/media-content.tsx");
// Buttons under webhook and bot messages, with the press handling: loaded with the first such message.
const MessageButtons = lazy(() => import("./message-buttons.tsx"));
// What a message of a chat that sends on to another app says about its way there (Chat Bridge): loaded only for such chats.
const BridgeStamp = lazy(() => bridgeChunk().then((m) => ({ default: m.BridgeStamp })));
const BridgeFailedRow = lazy(() => bridgeChunk().then((m) => ({ default: m.BridgeFailedRow })));
const BridgeRestoreRow = lazy(() => bridgeChunk().then((m) => ({ default: m.BridgeRestoreRow })));
const ReactionBar = lazy(() => import("./message-menu.tsx").then((m) => ({ default: m.ReactionBar })));
// A poll and its voting: loaded with the first poll a chat shows.
const PollView = lazy(() => import("./poll-view.tsx"));
// Cards of a shared place or contact: loaded with the first one a chat shows.
const sharedCards = () => import("./shared-card-view.tsx");
const LocationCard = lazy(async () => ({ default: (await sharedCards()).LocationCard }));
const ContactCard = lazy(async () => ({ default: (await sharedCards()).ContactCard }));
const MessageMedia = lazy(() => mediaChunk().then((m) => ({ default: m.MessageMedia })));
const AlbumMedia = lazy(() => mediaChunk().then((m) => ({ default: m.AlbumMedia })));
const PendingMediaView = lazy(() => mediaChunk().then((m) => ({ default: m.PendingMediaView })));
const PendingAlbumMedia = lazy(() => mediaChunk().then((m) => ({ default: m.PendingAlbumMedia })));
// Service lines and the forward and via-bot headers load with the first
// message that has one, or once the app is idle (messaging-root.tsx); until
// then a blank line holds their place.
const extras = () => import("./message-extras.tsx");
const systemLine = preloadable(async () => ({ default: (await extras()).SystemLine }));
const forwardLine = preloadable(async () => ({ default: (await extras()).ForwardLine }));
const viaLine = preloadable(async () => ({ default: (await extras()).ViaLine }));
const LinkPreviewCard = lazy(async () => ({ default: (await extras()).LinkPreviewCard }));
const SystemLine = systemLine.Component;
const ForwardLine = forwardLine.Component;
const ViaLine = viaLine.Component;
export const messageExtrasPreloads: readonly (() => Promise<void>)[] = [systemLine.preload, forwardLine.preload, viaLine.preload];

const RESERVED = { visibility: "hidden" } as const;

/** An empty line of the given class in place of one whose code is still loading. */
function LineReserve({ className, seq }: { className: string; seq?: number }) {
	"use no memo";
	return (
		<span className={className} data-seq={seq} style={RESERVED} aria-hidden="true">
			{"\u00a0"}
		</span>
	);
}

interface Shape {
	readonly kind: MediaKind;
	readonly width: number;
	readonly height: number;
}

/** The box a message's media will fill, shown while the media chunk loads. */
function MediaReserve({ shape, count, visual, caption = "" }: { shape: Shape; count: number; visual: boolean; caption?: string }) {
	"use no memo";
	if (count > 1 && visual) return <span className="media-box" style={boxStyle(albumBox(count))} />;
	if (count > 1) {
		return (
			<span className="media-slot">
				{Array.from({ length: count }, (_, index) => (
					<span key={index} className="media-box card" />
				))}
			</span>
		);
	}
	if (isVisual(shape)) return <span className="media-box" style={boxStyle(captionedBox(mediaBox(shape.width, shape.height), caption))} />;
	return <span className="media-box card" />;
}

/** Keys of an album's messages joined by "," (the list passes a string so memo holds). */
function splitKeys(albumKeys: string): string[] {
	return albumKeys === "" ? [] : albumKeys.split(",");
}

/** Whether every message of an album is a photo or video (a grid) rather than files (a stack). */
function visualAlbum(items: readonly ({ readonly kind: MediaKind } | undefined)[]): boolean {
	return items.every((media) => media === undefined || isVisual(media));
}

interface MessageItemProps {
	chatId: number;
	itemKey: string;
	/** Albums: every message's key joined by "," (this item is the first); "" for a single message. */
	albumKeys?: string;
	chat: Chat | null;
	/** Read position of the other side, for the read ticks. */
	readOutboxMaxSeq: number;
	/** Keyboard roving focus: only one message is in the tab order. */
	tabbable: boolean;
	/** Continues the previous message's run of bubbles (same sender, close in time). */
	runPrev?: boolean;
	/** The next message continues this one's run. */
	runNext?: boolean;
}

export const MessageItem = memo(function MessageItem({ chatId, itemKey, albumKeys = "", chat, readOutboxMaxSeq, tabbable, runPrev = false, runNext = false }: MessageItemProps) {
	const { store } = useServices();
	const keys = splitKeys(albumKeys);
	// An album's caption, reactions and menu belong to the message carrying the text (else the first).
	const captionKey =
		keys.find((key) => {
			const candidate = store.item(chatId, key);
			return candidate?.kind === "message" ? candidate.message.text !== "" : candidate?.kind === "pending" && candidate.pending.text !== "";
		}) ?? itemKey;
	const item = useItem(chatId, captionKey);
	if (item === undefined) return null;
	if (item.kind === "pending") {
		return (
			<PendingBubble
				chatId={chatId}
				itemKey={captionKey}
				rowKey={itemKey}
				albumKeys={keys}
				pending={item.pending}
				chat={chat}
				tabbable={tabbable}
				runPrev={runPrev}
				runNext={runNext}
			/>
		);
	}
	if (item.message.action !== null) {
		return (
			<Suspense fallback={<LineReserve className="system" seq={item.message.seq} />}>
				<SystemLine message={item.message} channel={chat?.type === "channel"} />
			</Suspense>
		);
	}
	return (
		<MessageBubble
			chatId={chatId}
			itemKey={captionKey}
			rowKey={itemKey}
			albumKeys={keys}
			message={item.message}
			chat={chat}
			readOutboxMaxSeq={readOutboxMaxSeq}
			tabbable={tabbable}
			runPrev={runPrev}
			runNext={runNext}
		/>
	);
});

/** Classes of a message in a run of bubbles: tighter spacing, inner corners and the tail (styles: .run-prev, .run-next). */
function runClasses(runPrev: boolean, runNext: boolean): string {
	return [runPrev ? "run-prev" : "", runNext ? "run-next" : ""].filter(Boolean).join(" ");
}

/**
 * The sender's name over the first bubble of a run; later bubbles keep it
 * for screen readers only, so each message still says who wrote it.
 */
function SenderName({ name, tone, hidden, children }: { name: string; tone: string; hidden: boolean; children?: ReactNode }) {
	"use no memo";
	if (hidden) return <span className="sr-only">{name}</span>;
	return (
		<span className={`who s-${tone}`}>
			{name}
			{children}
		</span>
	);
}

/** Context menu on right click, long press or the keyboard (Enter, Shift+F10, Menu key). */
function useMenuTrigger(chatId: number, itemKey: string) {
	const ui = useUi();
	return useContextTrigger((x, y, pressed) => {
		const media = pressed instanceof Element ? pressed.closest<HTMLElement>("[data-media-seq]") : null;
		const mediaSeq = Number(media?.dataset.mediaSeq ?? 0);
		ui.menu.set({ chatId, key: itemKey, anchor: pointAnchor(x, y), ...(mediaSeq === 0 ? {} : { mediaSeq }) });
	}, true);
}

/**
 * `fromId`: the sender, named in the external link confirmation. A tapped
 * mention opens that person's card (mention-entity.tsx); a #hashtag searches
 * the conversation for it. `app`: the app the chat is synced with ("zalo"), if any.
 */
function useRichContext(fromId: number, app: string | undefined, chatId: number): RichContext {
	const { self } = useServices();
	const ui = useUi();
	const searchChat = useContext(ChatSearchContext);
	return {
		selfId: self.id,
		selfUsername: self.username,
		openLink: linkOpener((url, text) => ui.dialog.set({ kind: "link", url, text, fromId })),
		personCards: true,
		// In a synced chat an "@word" names someone of the other app (Telegram), or nobody (Zalo, whose
		// tag of everyone is "@All"), never a Chat user: the bridge turns the other app's mentions
		// of known people into mentions by id.
		...(app !== undefined ? { noUsernames: true } : {}),
		// A Telegram "@username" the bridge could not tie to a person is looked up when tapped.
		...(app === "telegram" ? { bridgeMentions: chatId } : {}),
		...(searchChat === null ? {} : { searchHashtag: searchChat }),
	};
}

/**
 * `edited`: "đã sửa" or "đã cập nhật" before the time; "" for none.
 * `silent`: the bell-off mark of a message posted without a notification
 * (mockups/integrations.html#alert-grouping), with this accessible name; "" for none.
 * `viaAi`: "qua AI" on your own message sent through an AI tool, with its explanation; null for none.
 */
function Stamp({
	date,
	edited,
	silent = "",
	viaAi = null,
	children,
}: {
	date: number;
	edited: string;
	silent?: string;
	viaAi?: { readonly label: string; readonly title: string } | null;
	children?: ReactNode;
}) {
	"use no memo";
	const { locale } = useI18n();
	return (
		<span className="stamp">
			{viaAi !== null && (
				<span className="msg-ai" title={viaAi.title}>
					{viaAi.label}
				</span>
			)}
			{silent !== "" && <LabelledIcon name="bell-off" label={silent} className="silent-mark" />}
			{edited !== "" ? `${edited} ${clock(date, locale)}` : clock(date, locale)}
			{children}
		</span>
	);
}

function ReplyQuote({ chatId, seq, quote }: { chatId: number; seq: number; quote: ReplyPart | undefined }) {
	"use no memo";
	const copy = useCopy();
	const { store } = useServices();
	const target = useHeldMessage(chatId, seq);
	const channel = useChat(chatId)?.type === "channel";
	const nameOf = useNameOf(target == null ? [] : namedUserIds(target));
	if (target === undefined) return <span className="reply">…</span>;
	if (target === null) {
		return <span className="reply">{copy.message.deleted}</span>;
	}
	const name = target.integrationLabel !== "" ? target.integrationLabel : nameOf(target.fromId);
	return (
		<button
			type="button"
			className={`reply s-${toneOf(target.fromId)}`}
			onClick={() => store.openWindow(chatId, seq, quote ?? null)}
		>
			<b>{name}</b>
			{quote !== undefined && !target.recalled ? (
				<span className="q part">{quote.text}</span>
			) : (
				<span className="q">{messagePreview(target, nameOf, copy, channel)}</span>
			)}
		</button>
	);
}

/** The faces of a pill: up to 3 latest people who reacted, newest first, "+N" for the rest. */
export function ReactorAvatars({ ids, more }: { ids: readonly number[]; more: number }) {
	"use no memo";
	return (
		<span className="r-avs" aria-hidden="true">
			{ids.map((id) => (
				<ReactorAvatar key={id} id={id} />
			))}
			{more > 0 && <span className="r-n">+{more}</span>}
		</span>
	);
}

/** One face of a pill: the person's photo over their initials, as beside their messages. */
function ReactorAvatar({ id }: { id: number }) {
	"use no memo";
	const { self } = useServices();
	const nameOf = useNameOf([id]);
	const user = useUser(id === self.id ? 0 : id);
	// Your own avatar shows your initials (and photo), not "Bạn".
	const mine = id === self.id;
	return <ChatAvatar id={id} name={mine ? self.name : nameOf(id)} size="xs" photoOf={id} photoId={mine ? self.photoId : (user?.photoId ?? "")} />;
}

/**
 * One reaction pill (Zalo placement, mockups/chat.html#rich-messages): a
 * click toggles yours; right click, a long press or the menu keys list who
 * reacted. Private chats and small groups show faces, others the count.
 */
function ReactionChip({ message, reaction, chat }: { message: StoredMessage; reaction: ReactionCount; chat: Chat | null }) {
	"use no memo";
	const copy = useCopy();
	const { remote, toasts, self } = useServices();
	const ui = useUi();
	const { emoji, count, chosen } = reaction;
	const peer = useUser(chat?.type === "private" ? chat.peerUserId : 0);
	const content = pillContent(chat, reaction, isSavedChat(chat, peer));
	const faces = content.kind === "avatars" ? content.ids : [];
	const nameOf = useNameOf(faces);
	const trigger = useContextTrigger(() => ui.dialog.set({ kind: "reactors", chatId: message.chatId, seq: message.seq, emoji }), true);
	const label =
		content.kind === "avatars"
			? copy.message.reactionBy(
					emoji,
					faces.map((id) => (id === self.id ? copy.message.youInList : nameOf(id))),
					count,
				)
			: copy.message.reaction(emoji, count, chosen);
	return (
		<button
			type="button"
			className="reaction"
			aria-pressed={chosen}
			aria-label={label}
			onClick={() => {
				remote
					.setReaction(message.chatId, message.seq, chosen ? "" : emoji)
					.catch((err: unknown) => toasts.show(isReactionRefused(err) ? copy.common.reactionRefused : copy.common.failed));
			}}
			{...trigger}
			// The message under the chip has its own menu: the chip's gestures stop here.
			onContextMenu={(event) => {
				event.stopPropagation();
				trigger.onContextMenu(event);
			}}
			onTouchStart={(event) => {
				event.stopPropagation();
				trigger.onTouchStart(event);
			}}
			onKeyDown={(event) => {
				// Enter and Space toggle the reaction; the menu keys list who reacted.
				if (event.key === "Enter") return;
				trigger.onKeyDown(event);
			}}
		>
			<span className="r-emoji" aria-hidden="true">
				{emoji}
			</span>
			{content.kind === "avatars" ? (
				<ReactorAvatars ids={content.ids} more={content.more} />
			) : (
				<span className="r-n" aria-hidden="true">
					{count}
				</span>
			)}
		</button>
	);
}

/**
 * Telegram placement: the reactions are the bubble's last line, inside it, with the time at its
 * end, so the bubble grows a line and they never cover the text.
 */
function Reactions({ message, chat, stamp }: { message: StoredMessage; chat: Chat | null; stamp: ReactNode }) {
	"use no memo";
	const copy = useCopy();
	if (message.reactions.length === 0) return null;
	return (
		<div className="reactions-line">
			<div className="reactions" role="group" aria-label={copy.message.reactions} title={copy.message.reactionsHint}>
				{message.reactions.map((reaction) => (
					<ReactionChip key={reaction.emoji} message={message} reaction={reaction} chat={chat} />
				))}
			</div>
			{stamp}
		</div>
	);
}

/** Buttons that show when the pointer is over a message (#context-menu); the keyboard has the menu. */
function QuickActions({
	chatId,
	itemKey,
	seq,
	label,
	onReply,
	reactions,
	mine,
}: {
	chatId: number;
	itemKey: string;
	seq: number;
	label: string;
	/** null: no reply button. */
	onReply: (() => void) | null;
	reactions: StoredMessage["reactions"];
	/** The user's own message: only the reaction button (reply, forward and the rest are in its menu: right click, long press). */
	mine: boolean;
}) {
	"use no memo";
	const copy = useCopy();
	const ui = useUi();
	// The quick reaction row loads and mounts once the pointer first reaches the emoji button.
	const [bar, setBar] = useState(false);
	const open = (event: MouseEvent<HTMLButtonElement>, picker: boolean) => {
		const box = event.currentTarget.getBoundingClientRect();
		const anchor: MenuAnchor = { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
		ui.menu.set(picker ? { chatId, key: itemKey, picker: true, anchor } : { chatId, key: itemKey, anchor });
	};
	return (
		<>
			{!mine && (
				<div className="msg-actions" role="toolbar" aria-label={label}>
					{/* Telegram shows a lone reply button; forward and the rest are in the message menu (right click, long press). A message that cannot be replied to gets the menu button instead. */}
					{onReply !== null ? (
						<button type="button" className="qa" tabIndex={-1} aria-label={copy.message.reply} onClick={onReply}>
							<Icon name="reply" small />
						</button>
					) : (
						<button type="button" className="qa" tabIndex={-1} aria-label={copy.message.more} onClick={(event) => open(event, false)}>
							<Icon name="dots" small />
						</button>
					)}
				</div>
			)}
			{/* Telegram-style: the reaction button sits on its own under the bubble. */}
			<button
				type="button"
				className="msg-react"
				tabIndex={-1}
				aria-label={copy.message.react}
				onPointerEnter={() => setBar(true)}
				onClick={(event) => open(event, true)}
			>
				<Icon name="smile" small />
			</button>
			{bar && (
				<Suspense fallback={null}>
					<ReactionBar chatId={chatId} seq={seq} reactions={reactions} onDone={() => setBar(false)} />
				</Suspense>
			)}
		</>
	);
}


interface BubbleProps {
	chatId: number;
	itemKey: string;
	/** Key of the list row (an album's first message); the item key otherwise. */
	rowKey?: string;
	/** Keys of an album's messages; empty for a single message. */
	albumKeys?: readonly string[];
	message: StoredMessage;
	chat: Chat | null;
	readOutboxMaxSeq: number;
	tabbable: boolean;
	/** Rendered again inside the message menu: no handlers, no focus. */
	inert?: boolean;
	runPrev?: boolean;
	runNext?: boolean;
}

/** The media of a message or album, in its reserved box until the media chunk is there. */
function MediaSlot({ chatId, message, albumKeys }: { chatId: number; message: StoredMessage; albumKeys: readonly string[] }) {
	"use no memo";
	const { store } = useServices();
	if (albumKeys.length > 1) {
		const shapes = albumKeys.map((key) => {
			const item = store.item(chatId, key);
			return item?.kind === "message" ? item.message.media : undefined;
		});
		const visual = visualAlbum(shapes);
		return (
			<Suspense fallback={<MediaReserve shape={message.media ?? { kind: "document", width: 0, height: 0 }} count={albumKeys.length} visual={visual} />}>
				<AlbumMedia chatId={chatId} keys={albumKeys} visual={visual} />
			</Suspense>
		);
	}
	const media = message.media;
	if (media === undefined) return null;
	return (
		<Suspense fallback={<MediaReserve shape={media} count={1} visual={isVisual(media)} caption={message.text} />}>
			<MessageMedia message={message} />
		</Suspense>
	);
}

export function MessageBubble({
	chatId,
	itemKey,
	rowKey = itemKey,
	albumKeys = [],
	message,
	chat,
	readOutboxMaxSeq,
	tabbable,
	inert = false,
	runPrev = false,
	runNext = false,
}: BubbleProps) {
	const copy = useCopy();
	const { store, self, backend, toasts } = useServices();
	const ui = useUi();
	const selection = useSelection(inert ? 0 : chatId);
	const ctx = useRichContext(message.fromId, chat?.externalApp, chatId);
	const intent = useIntent(chatId);
	// A chat that sends on to another app (Chat Bridge): where this message is on its way.
	const delivery = useDeliveryContext();
	const onItsWay = itemOf(delivery, message.seq);
	const preview = backend.features.has("linkPreview") ? backend.linkPreview(message) : null;
	const integration = message.integrationLabel !== "";
	const alert = integration ? splitAlert(message.text, message.entities) : null;
	// With a preview card or buttons the time goes on its own line at the end (mock #rich-messages);
	// reactions float over the bubble's edge and take no line.
	// Reactions take the time onto their own line, as Telegram shows them.
	const reacted = !message.recalled && message.reactions.length > 0;
	const trailingStamp = !message.recalled && (preview !== null || message.buttons.length > 0 || reacted);
	const trigger = useMenuTrigger(chatId, itemKey);
	const channel = chat?.type === "channel";
	// Channel posts speak as the channel (mockups/chat.html#channel): an admin's
	// own posts read like everyone else's, on the left under the channel name.
	const mine = message.fromId === store.selfId && !channel;
	const group = chat?.type === "group";
	const sender = useUser(mine || channel ? 0 : message.fromId);
	const senderName = integration ? message.integrationLabel : channel ? (chat?.title ?? "") : (sender?.name ?? copy.message.unknownUser);
	const tone = toneOf(message.fromId);
	const atMe = message.fromId !== store.selfId && mentionsSelf(message.text, message.entities, self.id, ownUsernameIn(chat?.externalApp, self.username));
	const recalled = message.recalled;
	// The bell-off mark tells a reader that a message came without a notification. Its sender
	// knows that already, and a chat synced with another app (Chat Bridge, read-only copy or
	// two-way) is imported silently as a whole, so there it would only say how the history arrived.
	const synced = chat?.externalApp !== undefined;
	// A synced group shows the sender's tag there ("BJ") as the other app does.
	const rank = useMemberRank(group && synced && !mine ? chatId : 0, message.fromId);
	const showSilent = message.silent && !recalled && message.fromId !== store.selfId && !synced;
	const unsupported =
		!recalled &&
		message.text === "" &&
		message.mediaKind === null &&
		message.poll === undefined &&
		message.location === undefined &&
		message.contact === undefined;
	const album = albumKeys.length > 1;
	const hasMedia = message.media !== undefined || album;
	// A sticker or a GIF alone is drawn bare, without the bubble, as Telegram does.
	const bare =
		!album &&
		message.media !== undefined &&
		isGifOrSticker(message.media) &&
		message.text === "" &&
		message.replyToSeq === 0 &&
		message.forward === null &&
		message.buttons.length === 0;
	// One to three emoji alone are drawn big without the bubble, as Telegram does (emoji-text.tsx).
	const jumbo =
		integration || hasMedia || preview !== null || message.buttons.length > 0 || message.forward !== null ? 0 : jumboCount(message.text);
	const read = mine && readOutboxMaxSeq >= message.seq;
	const admin = chat?.myRole === "admin" || chat?.myRole === "owner";
	// A recalled message keeps its place only: nothing to reply to, react to or forward.
	const canReply = (!channel || admin) && !message.recalled;
	const reply = canReply ? () => ui.intents.cell(chatId).set({ mode: "reply", seq: message.seq }) : null;

	const editing = !inert && intent?.mode === "edit" && intent.seq === message.seq;
	// Selecting: a click anywhere on the message takes it in or out (an album as a whole),
	// Shift+click the run from the last one; nothing in it opens or reacts meanwhile.
	const selected = selection !== null && selection.seqs.includes(message.seq);
	const toggleSelected = (range: boolean) => {
		if (selection === null) return;
		// Loaded with the selection bar, outside the first chunk.
		void import("./selection-actions.ts").then(({ albumSeqs, SELECTION_MAX, toggleSelection }) => {
			const current = ui.selection.get();
			if (current === null || current.chatId !== chatId) return;
			const items = store.items(chatId);
			const { selection: next, capped } = toggleSelection(current, items, albumSeqs(items, message), range);
			ui.selection.set(next);
			if (capped) toasts.show(copy.message.selectLimit(SELECTION_MAX));
		});
	};
	// While selecting, the whole message is the checkbox (mouse, touch and Space or Enter).
	const selectable = {
		role: "checkbox",
		"aria-checked": selected,
		"aria-label": copy.message.select(senderName),
		onClickCapture: (event: MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			toggleSelected(event.shiftKey);
		},
		onKeyDown: (event: KeyboardEvent) => {
			if (event.key !== " " && event.key !== "Enter") return;
			event.preventDefault();
			toggleSelected(event.shiftKey);
		},
	};
	const classes = [
		"msg",
		mine ? "mine" : "",
		channel ? "post" : "",
		atMe ? "at-me" : "",
		editing ? "editing" : "",
		selection !== null ? "selecting" : "",
		selected ? "selected" : "",
		runClasses(runPrev, runNext),
	]
		.filter(Boolean)
		.join(" ");
	const edited = message.editDate !== 0 && !recalled;
	// Alerts edited in place by their webhook read "đã cập nhật", not "đã sửa".
	const stamp = (
		<Stamp
			date={edited ? message.editDate : message.date}
			edited={edited ? (integration ? copy.message.updated : copy.message.edited) : ""}
			silent={showSilent ? copy.message.silent : ""}
			// Only the sender's own copy says it went through AI (the server sets it there alone).
			viaAi={message.sentViaAi === true && message.fromId === store.selfId && !recalled ? { label: copy.message.viaAi, title: copy.message.viaAiTitle } : null}
		>
			{mine && !recalled && !isSavedChat(chat, null) && (
				onItsWay !== null && delivery !== null ? (
					<Suspense fallback={null}>
						<BridgeStamp item={onItsWay} app={delivery.app} />
					</Suspense>
				) : (
					<LabelledIcon
						name={read ? "checks" : "check"}
						label={read ? copy.message.read : copy.message.sentTick}
						className={read ? "read" : undefined}
					/>
				)
			)}
		</Stamp>
	);
	const showSender = !mine && (group || channel);
	return (
		<div
			className={classes}
			data-key={rowKey}
			data-seq={message.seq}
			tabIndex={inert ? undefined : tabbable ? 0 : -1}
			{...(selection === null ? {} : selectable)}
			{...(inert || selection !== null ? {} : trigger)}
			onDoubleClick={
				inert || reply === null || selection !== null
					? undefined
					: (event) => {
							if ((event.target as Element).closest("a, button, .spoiler, .tap") !== null) return;
							window.getSelection()?.removeAllRanges();
							reply();
						}
			}
		>
			{selection !== null && (
				<span className="select-tick" aria-hidden="true">
					{selected && <Icon name="check" small />}
				</span>
			)}
			{/* The avatar stands by the last bubble of a run; the others keep its room. */}
			{group && !mine && runNext && <span className="avatar-gap" aria-hidden="true" />}
			{group && integration && !runNext && (
				<span className={`avatar sm av-${integrationTone(message.integrationLabel)}`} aria-hidden="true">
					<Icon name="webhook" small />
				</span>
			)}
			{group && !mine && !integration && !runNext && (
				<button
					type="button"
					className="avatar-btn"
					aria-label={senderName}
					tabIndex={inert ? -1 : undefined}
					onClick={() => ui.dialog.set({ kind: "profile", userId: message.fromId })}
				>
					<ChatAvatar
						id={message.fromId}
						name={senderName}
						size="sm"
						bot={sender?.isBot === true}
						photoOf={message.fromId}
						photoId={sender?.photoId ?? ""}
					/>
				</button>
			)}
			{recalled ? (
				<div className="bubble recalled">
					{showSender && <SenderName name={senderName} tone={tone} hidden={runPrev} />}
					<p>
						{copy.message.recalled}
						{stamp}
					</p>
				</div>
			) : unsupported ? (
				<div className="bubble unsupported">
					<Icon name="alert" />
					<div>
						<p>{copy.message.unsupportedTitle}</p>
						<small>{copy.message.unsupportedBody(senderName)}</small>
						<button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
							{copy.message.reload}
						</button>
					</div>
				</div>
			) : (
				<div
					className={
						integration
							? `bubble integration${alert === null ? "" : ` ${alert.status}`}`
							: hasMedia
								? bare
									? "bubble media bare"
									: "bubble media"
								: jumbo > 0
									? `bubble jumbo j${jumbo}`
									: "bubble"
					}
				>
					{integration && (
						<span className="int-label">
							<Icon name="webhook" />
							{copy.message.integration(message.integrationLabel)}
						</span>
					)}
					{showSender && !integration && (
						<SenderName name={senderName} tone={tone} hidden={runPrev}>
							{sender?.isBot === true && <span className="tag">{copy.bot.tag}</span>}
							{rank !== "" && <span className="rank">{rank}</span>}
						</SenderName>
					)}
					{message.forward !== null && (
						<Suspense fallback={<LineReserve className="fwd" />}>
							<ForwardLine message={message} />
						</Suspense>
					)}
					{message.viaBotId !== 0 && (
						<Suspense fallback={<LineReserve className="via-bot" />}>
							<ViaLine botId={message.viaBotId} />
						</Suspense>
					)}
					{message.replyToSeq !== 0 && <ReplyQuote chatId={chatId} seq={message.replyToSeq} quote={message.replyQuote} />}
					{message.mediaKind !== null && !hasMedia && <p className="via">{copy.message.media}</p>}
					{hasMedia && <MediaSlot chatId={chatId} message={message} albumKeys={albumKeys} />}
					{message.location !== undefined && (
						<Suspense fallback={<div className="lp share-card" />}>
							<LocationCard location={message.location} />
						</Suspense>
					)}
					{message.contact !== undefined && (
						<Suspense fallback={<div className="lp share-card" />}>
							<ContactCard contact={message.contact} message={message} />
						</Suspense>
					)}
					{message.poll !== undefined ? (
						<Suspense fallback={<p>{stamp}</p>}>
							<PollView chatId={chatId} seq={message.seq} poll={message.poll} mine={message.fromId === store.selfId} inert={inert} stamp={trailingStamp ? null : stamp} />
						</Suspense>
					) : alert === null ? (
						<RichText text={message.text} entities={message.entities} ctx={ctx} tail={trailingStamp ? undefined : stamp} />
					) : (
						<>
							<div className="int-title">
								<span className={`sev ${alert.status}`}>{alert.status === "firing" ? copy.message.alertFiring : copy.message.alertResolved}</span>
								<RichText
									text={alert.title.text}
									entities={alert.title.entities}
									ctx={ctx}
									tail={trailingStamp || alert.body.text !== "" ? undefined : stamp}
								/>
							</div>
							{alert.body.text !== "" && (
								<RichText text={alert.body.text} entities={alert.body.entities} ctx={ctx} tail={trailingStamp ? undefined : stamp} />
							)}
						</>
					)}
					{message.buttons.length > 0 && (
						<Suspense fallback={null}>
							<MessageButtons message={message} ctx={ctx} />
						</Suspense>
					)}
					{preview !== null && (
						<Suspense fallback={null}>
							<LinkPreviewCard preview={preview} message={message} ctx={ctx} />
						</Suspense>
					)}
					{trailingStamp && !reacted && <p>{stamp}</p>}
					{!inert && (
						<QuickActions
							chatId={chatId}
							itemKey={itemKey}
							seq={message.seq}
							label={mine ? copy.message.quickActionsMine : copy.message.quickActions(senderName)}
							onReply={reply}
							mine={mine}
							reactions={message.reactions}
						/>
					)}
					<Reactions message={message} chat={chat} stamp={stamp} />
					{mine && !inert && delivery !== null && onItsWay !== null && (onItsWay.status === "failed" || onItsWay.status === "unknown") && (
						<Suspense fallback={null}>
							<BridgeFailedRow chatId={chatId} seq={message.seq} />
						</Suspense>
					)}
					{message.fileRestorable === true && !inert && chat?.externalApp !== undefined && (
						<Suspense fallback={null}>
							<BridgeRestoreRow chatId={chatId} seq={message.seq} app={chat.externalApp} />
						</Suspense>
					)}
				</div>
			)}
		</div>
	);
}

interface PendingProps {
	chatId: number;
	itemKey: string;
	/** Key of the list row (an album's first message); the item key otherwise. */
	rowKey?: string;
	/** Keys of an album being sent; empty for a single message. */
	albumKeys?: readonly string[];
	pending: PendingMessage;
	chat: Chat | null;
	tabbable: boolean;
	inert?: boolean;
	runPrev?: boolean;
	runNext?: boolean;
}

function PendingMediaSlot({ chatId, pending, albumKeys }: { chatId: number; pending: PendingMessage; albumKeys: readonly string[] }) {
	"use no memo";
	const { store } = useServices();
	if (albumKeys.length > 1) {
		const shapes = albumKeys.map((key) => {
			const item = store.item(chatId, key);
			return item?.kind === "pending" ? item.pending.media : undefined;
		});
		const visual = visualAlbum(shapes);
		return (
			<Suspense fallback={<MediaReserve shape={pending.media ?? { kind: "document", width: 0, height: 0 }} count={albumKeys.length} visual={visual} />}>
				<PendingAlbumMedia chatId={chatId} keys={albumKeys} visual={visual} />
			</Suspense>
		);
	}
	const media = pending.media;
	if (media === undefined) return null;
	return (
		<Suspense fallback={<MediaReserve shape={media} count={1} visual={isVisual(media)} caption={pending.text} />}>
			<PendingMediaView pending={pending} />
		</Suspense>
	);
}

export function PendingBubble({
	chatId,
	itemKey,
	rowKey = itemKey,
	albumKeys = [],
	pending,
	chat,
	tabbable,
	inert = false,
	runPrev = false,
	runNext = false,
}: PendingProps) {
	const copy = useCopy();
	const { source, toasts, self } = useServices();
	// Media sends show their upload state (progress, cancel, retry) on the file itself.
	const hasMedia = pending.media !== undefined || albumKeys.length > 1;
	const connection = useConnection();
	const ctx = useRichContext(self.id, chat?.externalApp, chatId);
	const trigger = useMenuTrigger(chatId, itemKey);
	// A post being sent already reads as the channel's, like the posts around it.
	const channel = chat?.type === "channel";
	const failed = pending.failure !== null;
	const waiting = connection === "offline" || connection === "waiting";
	const icon = failed ? "alert" : "clock";
	const label = failed ? copy.message.failed : waiting ? copy.message.queued : copy.message.sending;
	const stamp = (
		<Stamp date={pending.date} edited="">
			<LabelledIcon name={icon} label={label} className={failed ? "fail" : undefined} />
		</Stamp>
	);
	const bubble = (
		<div className={hasMedia ? "bubble media" : "bubble"}>
			{channel && (runPrev ? <span className="sr-only">{chat.title}</span> : <span className="who">{chat.title}</span>)}
			{pending.replyToSeq !== 0 && <ReplyQuote chatId={chatId} seq={pending.replyToSeq} quote={pending.replyQuote} />}
			{hasMedia && <PendingMediaSlot chatId={chatId} pending={pending} albumKeys={albumKeys} />}
			<RichText text={pending.text} entities={pending.entities} ctx={ctx} tail={stamp} />
		</div>
	);
	return (
		<div
			className={[channel ? "msg post" : "msg mine", runClasses(runPrev, runNext)].filter(Boolean).join(" ")}
			data-key={rowKey}
			tabIndex={inert ? undefined : tabbable ? 0 : -1}
			{...(inert ? {} : trigger)}
		>
			{failed && !hasMedia ? (
				<div className="msg-stack">
					{bubble}
					{!inert && (
						<div className="failed-row">
							{copy.message.notSent}
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => {
									source.retryOutbox(pending.outboxId).catch(() => toasts.show(copy.common.failed));
								}}
							>
								{copy.message.resend}
							</button>
						</div>
					)}
				</div>
			) : (
				bubble
			)}
		</div>
	);
}
