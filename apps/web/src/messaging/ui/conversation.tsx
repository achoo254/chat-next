// The open chat or topic (mockups/chat.html#app, #channel, #topics,
// #topic-states, #connection-states).
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import type { Chat } from "@achoo254/chat-core";
import { compactWindow, isPictureInPictureSupported, useCompactPin } from "../../compact/compact-window-store.ts";
import { useLoader } from "../../components/delayed-loader.tsx";
import { Icon } from "../../components/icon.tsx";
import { AiMark } from "../../machines/ai-mark.tsx";
import { readStoredLocale } from "../../i18n/i18n.tsx";
import { navigate, paths } from "../../router.tsx";
import { useCopy } from "../copy/use-copy.ts";
import type { MessagingCopy } from "../copy/vi.ts";
import { appName, chatKind, dialogTitle, isSavedChat } from "../data/format.ts";
import type { Topic } from "../data/pending-backend.ts";
import { Permission } from "../data/remote.ts";
import { useChat, useConnection, useDialog, useListEntry, useMediaLimits, useServices, useTopics, useUser, useWindow } from "../data/services.tsx";
import { addAttachments, dragHasFiles, viewer } from "../media/media-state.ts";
import { sizeLimitLabel } from "../media/size-limit-label.ts";
import { useI18n } from "../../i18n/i18n.tsx";
import { useOnlineCount } from "./online-count.ts";
import { useIncomingSound } from "./incoming-sound.ts";
import { MessageList } from "./message-list.tsx";
import { MiniAppChipSlot } from "./mini-app-slot.tsx";
import { ChatAvatar, chatPhoto } from "./parts.tsx";
import { presenceText, usePresence } from "./presence.tsx";
import { TopicIco } from "./topic-ico.tsx";
import { useSurface } from "./surface.ts";
import { BridgeDeliveryContext, bridgeChunk, useBridgeDelivery } from "./bridge-delivery.tsx";
import { ChatSearchContext, openAiPanel, useCell, useUi } from "./ui-context.tsx";
import { useSelection } from "./selection.ts";

const BridgeRefusals = lazy(() => bridgeChunk().then((m) => ({ default: m.BridgeRefusals })));
const MenuLayer = lazy(() => import("./message-menu.tsx"));
const SelectionBar = lazy(() => import("./selection-bar.tsx"));
// The composer and its editor load apart from the startup code (fetched when
// the browser is idle, or with the first chat opened), as Telegram Web loads
// its message input; until then the chat shows the box waiting. Its words
// beyond the placeholder are screen copy (use-screens-copy.ts): the preload
// fetches them in the current language too, and should a chat open before
// they are in, the box waits in place (Suspense) instead of the whole app.
type ComposerCode = typeof import("./composer.tsx");
let composerCode: ComposerCode | null = null;
let composerFetch: Promise<ComposerCode> | null = null;

function loadComposer(): Promise<ComposerCode> {
	composerFetch ??= import("./composer.tsx").then(
		(code) => {
			composerCode = code;
			return code;
		},
		(error: unknown) => {
			// A failed fetch (offline, a new deployment) is tried again by the next chat.
			composerFetch = null;
			throw error;
		},
	);
	return composerFetch;
}

/** Fetches the composer, its words in the current language and its editor ahead of the first chat opened. */
export async function preloadComposer(): Promise<void> {
	// The screen copy module ships with the screens (never with the startup code): fetched here, then its language.
	const screensCopy = import("../copy/use-screens-copy.ts").then(({ useScreensCopy }) => useScreensCopy.preload(readStoredLocale()));
	await Promise.all([loadComposer(), screensCopy]);
	const { preloadPlainTextEditor } = await import("../../components/plain-text-box.tsx");
	await preloadPlainTextEditor();
}

/** The composer's code: there at once when fetched before, else fetched now (null until it is in). */
function useComposerCode(): ComposerCode | null {
	const [code, setCode] = useState(composerCode);
	useEffect(() => {
		if (code !== null) return;
		let active = true;
		loadComposer().then(
			(loaded) => {
				if (active) setCode(loaded);
			},
			(error: unknown) => console.warn("composer failed to load", error),
		);
		return () => {
			active = false;
		};
	}, [code]);
	return code;
}

/** The composer's text box, busy, with its placeholder: while its code or its words load. */
function ComposerWaiting({ label, placeholder }: { label: string; placeholder: string }) {
	"use no memo";
	return (
		<div className="composer-wrap">
			<div className="composer">
				<div className="plain-text-box composer-field" role="textbox" aria-label={label} aria-placeholder={placeholder} aria-multiline="true" aria-busy="true" aria-disabled="true" />
			</div>
		</div>
	);
}

/** The composer, or while its code (or, in another language, its words) loads its text box waiting. */
function ChatComposer(props: Parameters<ComposerCode["Composer"]>[0]) {
	const code = useComposerCode();
	const waiting = <ComposerWaiting label={props.label} placeholder={props.placeholder} />;
	if (code === null) return waiting;
	return (
		<Suspense fallback={waiting}>
			<code.Composer {...props} />
		</Suspense>
	);
}
const MediaViewer = lazy(() => import("../media/viewer.tsx"));
// A bot's profile and "Bắt đầu" load with the first bot chat opened before it was started.
const botChat = () => import("../bots/bot-chat.tsx");
const BotProfileCard = lazy(() => botChat().then((m) => ({ default: m.BotProfileCard })));
const BotStartBar = lazy(() => botChat().then((m) => ({ default: m.BotStartBar })));
const BotNotRunningBanner = lazy(() => botChat().then((m) => ({ default: m.BotNotRunningBanner })));

/** The photo and video viewer of this chat (mockups/media.html#viewer), loaded when first opened. */
function ViewerLayer({ chatId }: { chatId: number }) {
	"use no memo";
	const target = useCell(viewer);
	if (target === null || target.chatId !== chatId) return null;
	return (
		<Suspense fallback={null}>
			<MediaViewer key={`${target.chatId}:${target.seq}`} chatId={target.chatId} seq={target.seq} onClose={() => viewer.set(null)} />
		</Suspense>
	);
}

/** Files dragged over the chat (#attach, right pane): what happens when they are dropped. */
function DropZone({ count, maxBytes }: { count: number; maxBytes: number }) {
	"use no memo";
	const copy = useCopy();
	const { locale } = useI18n();
	return (
		<div className="drop-zone" role="status">
			<Icon name="upload" />
			<strong>{copy.composer.dropTitle}</strong>
			<span>{copy.composer.dropBody(count, sizeLimitLabel(maxBytes, locale))}</span>
		</div>
	);
}

/** Whether the user may send media in the chat (groups: the SEND_MEDIA permission). */
function canSendMedia(chat: Chat): boolean {
	const admin = chat.myRole === "admin" || chat.myRole === "owner";
	if (chat.type === "group") return admin || (chat.myPermissions & Permission.sendMedia) !== 0;
	return true;
}

/** The message menu loads on first use. */
function MessageMenu({ chat, readOutboxMaxSeq }: { chat: Chat; readOutboxMaxSeq: number }) {
	"use no memo";
	const ui = useUi();
	const target = useCell(ui.menu);
	if (target === null) return null;
	return (
		<Suspense fallback={null}>
			<MenuLayer
				key={`${target.chatId}:${target.key}:${target.picker === true ? 1 : 0}:${target.anchor.left}:${target.anchor.top}`}
				chatId={target.chatId}
				itemKey={target.key}
				chat={chat}
				picker={target.picker === true}
				mediaSeq={target.mediaSeq ?? 0}
				anchor={target.anchor}
				readOutboxMaxSeq={readOutboxMaxSeq}
			/>
		</Suspense>
	);
}

// The pinned bar loads with the first chat that has a pinned message.
const PinnedBar = lazy(() => import("./pinned-bar.tsx"));
// Search in the chat (mockups/search.html#in-chat) loads when first opened.
const InChatSearch = lazy(() => import("../search/in-chat-search.tsx"));

function OfflineBanner({ chatId }: { chatId: number }) {
	"use no memo";
	const copy = useCopy();
	const connection = useConnection();
	const pending = useWindow(chatId)?.pendingCount ?? 0;
	if (connection !== "offline" && connection !== "waiting") return null;
	return (
		<div className="banner warn" role="status">
			<Icon name="wifi-off" small />
			{copy.convo.offlineBanner(pending)}
		</div>
	);
}

function Subtitle({ chat, topic, groupTitle }: { chat: Chat; topic: Topic | null; groupTitle: string }) {
	"use no memo";
	const copy = useCopy();
	const connection = useConnection();
	const peer = useUser(chat.type === "private" ? chat.peerUserId : 0);
	const saved = isSavedChat(chat, peer);
	const presence = usePresence(chat.type === "private" && peer?.isBot !== true && !saved ? chat.peerUserId : 0);
	const online = useOnlineCount(chat.type === "group" && !chat.left ? chat.id : 0);
	if (connection === "connecting") {
		return (
			<span className="status-line">
				<span className="spin" aria-hidden="true" />
				{copy.convo.connecting}
			</span>
		);
	}
	if (connection === "offline" || connection === "waiting") return <span>{copy.convo.waitingNetwork}</span>;
	if (saved) return <span>{copy.convo.savedSubtitle}</span>;
	if (topic !== null) {
		// The server does not count a topic's messages yet: show the count only when known.
		const parts = [
			topic.closed ? (topic.messageCount > 0 ? copy.topics.closedHead(topic.messageCount) : copy.topics.closedShort) : "",
			!topic.closed && topic.messageCount > 0 ? copy.topics.messageCount(topic.messageCount) : "",
			groupTitle,
		].filter((part) => part !== "");
		return <span>{parts.join(" · ")}</span>;
	}
	switch (chat.type) {
		case "channel":
			return (
				<span>
					{chat.myRole === "owner" ? copy.convo.channelOwner : chat.myRole === "admin" ? copy.convo.channelAdmin : copy.convo.subscribers(chat.memberCount)}
				</span>
			);
		case "group":
			return (
				<span>
					{copy.convo.members(chat.memberCount)}
					{online !== null && <span className="online-part">{copy.convo.onlinePart(online)}</span>}
				</span>
			);
		default:
			if (peer?.isBot === true) return <span>{copy.bot.subtitle(peer.username)}</span>;
			return <span>{presence === null ? "" : presenceText(presence, copy)}</span>;
	}
}

function canSend(chat: Chat): boolean {
	if (chat.left) return false;
	// A read-only copy of another app (Chat Bridge): the server refuses every send, so the composer gives way to a note.
	if (chat.externalSource !== undefined) return false;
	const admin = chat.myRole === "admin" || chat.myRole === "owner";
	if (chat.type === "channel") return admin;
	if (chat.type === "group") return admin || (chat.myPermissions & Permission.sendMessages) !== 0;
	return true;
}

/**
 * Says where the message goes (#composer-states): a person, a group (with the @ hint) or a topic,
 * and the app it goes on to when the chat is synced with one (Chat Bridge), in place of a note above.
 */
function placeholderFor(chat: Chat, topic: Topic | null, title: string, copy: MessagingCopy, saved: boolean, app: string | null): string {
	if (saved) return copy.composer.placeholderSaved;
	if (chat.type === "channel") return copy.composer.channelPlaceholder;
	if (topic?.closed === true) return copy.topics.closedPlaceholder;
	const to =
		topic !== null ? copy.composer.placeholderGroup(topic.title) : chat.type === "group" ? copy.composer.placeholderGroup(title) : copy.composer.placeholder(title);
	return app === null ? to : copy.composer.via(to, appName(app));
}

/** Subscribers of a channel get a notifications switch in place of the composer. */
function ChannelBar({ chatId }: { chatId: number }) {
	"use no memo";
	const copy = useCopy();
	const { remote, toasts } = useServices();
	const muted = useListEntry(chatId)?.muted === true;
	return (
		<div className="sub-bar">
			<button
				type="button"
				className="btn"
				aria-pressed={muted}
				onClick={() => remote.setDialogMute(chatId, muted ? 0 : "forever").catch(() => toasts.show(copy.common.failed))}
			>
				<Icon name={muted ? "bell" : "bell-off"} />
				<span>{muted ? copy.convo.unmute : copy.convo.mute}</span>
			</button>
		</div>
	);
}

/**
 * In place of the composer once the user is no longer in a group or channel
 * (removed, banned or left): why, and a way out. The chat is already gone
 * from the list and its messages from this device.
 */
function LeftBar({ chat }: { chat: Chat }) {
	"use no memo";
	const copy = useCopy();
	const channel = chat.type === "channel";
	const text =
		chat.type !== "group" && !channel ? copy.convo.left : chat.removed ? copy.convo.removedChat(channel) : copy.convo.leftChat(channel);
	return (
		<div className="closed-bar">
			<Icon name={chat.removed ? "ban" : "lock"} small />
			<span role="status">{text}</span>
			<button type="button" className="btn btn-sm" onClick={() => navigate(paths.home)}>
				{copy.convo.closeChat}
			</button>
		</div>
	);
}

/** In the compact window: keeps it on this chat whatever the page opens, or lets it follow the page again. */
function CompactPinButton({ chatId, topicId }: { chatId: number; topicId: number }) {
	const copy = useCopy();
	const pinned = useCompactPin() !== null;
	const label = pinned ? copy.convo.compactUnpin : copy.convo.compactPin;
	return (
		<button
			type="button"
			className="icon-btn"
			aria-pressed={pinned}
			aria-label={label}
			title={label}
			onClick={() => (pinned ? compactWindow.unpin() : compactWindow.pinChat({ chatId, topicId }))}
		>
			<Icon name="pin" />
		</button>
	);
}

interface ConversationProps {
	chatId: number;
	topicId: number;
	infoOpen: boolean;
	/** The chat's AI panel shows beside the conversation. */
	aiOpen?: boolean;
}

export function Conversation({ chatId, topicId, infoOpen, aiOpen = false }: ConversationProps) {
	const copy = useCopy();
	const ui = useUi();
	const { compact } = useSurface();
	const { store, source } = useServices();
	const chat = useChat(chatId);
	const view = useDialog(chatId);
	const peer = useUser(chat?.type === "private" ? chat.peerUserId : 0);
	const topics = useTopics(chatId, chat?.forum === true);
	const topic = topics === null ? null : (topics.find((t) => t.id === topicId) ?? topics.find((t) => t.general) ?? topics[0] ?? null);
	const effectiveTopic = topic?.id ?? 0;
	const limits = useMediaLimits();
	const window_ = useWindow(chatId);
	const selection = useSelection(chatId);
	// Leaving the chat ends selecting there.
	useEffect(
		() => () => {
			if (ui.selection.get()?.chatId === chatId) ui.selection.set(null);
		},
		[ui, chatId],
	);
	const [dragging, setDragging] = useState<number | null>(null);
	const dragDepth = useRef(0);
	// The search bar in place of the header, for the chat (and topic) it was opened in;
	// `query` fills it (a tapped #hashtag), `opened` tells each opening apart.
	const [searchIn, setSearchIn] = useState<{ chatId: number; topicId: number; query: string; opened: number } | null>(null);
	const searching = searchIn !== null && searchIn.chatId === chatId && searchIn.topicId === effectiveTopic;
	// A chat that sends on to another app (Chat Bridge) shows where each message is on its way.
	const delivery = useBridgeDelivery(chatId);
	const openSearch = (query: string) => setSearchIn((open) => ({ chatId, topicId: effectiveTopic, query, opened: (open?.opened ?? 0) + 1 }));
	useIncomingSound(chatId);
	// Shares one loader timing with the message list (LoaderScope in chat-screen.tsx).
	const loader = useLoader(chat === undefined);

	// Before the message list's own effects, which start reading the chat:
	// the unread divider is placed from the read position the reader found.
	useLayoutEffect(() => {
		store.openWindow(chatId);
		// Opening a chat ends "marked as unread" (on every session). Marking the
		// open chat unread from the list keeps the mark until it is opened again.
		if (store.dialog(chatId)?.dialog.unreadMark === true) {
			source.setDialogUnreadMark(chatId, false).catch(() => undefined);
		}
	}, [store, source, chatId]);

	useEffect(() => {
		ui.menu.set(null);
	}, [ui, chatId, effectiveTopic]);

	if (loader !== null || chat === undefined) {
		return (
			<section className="convo" aria-busy="true">
				{loader}
			</section>
		);
	}
	if (chat === null) {
		return (
			<section className="convo">
				<div className="empty">
					<Icon name="message" />
					<strong>{copy.convo.notFound}</strong>
					<span>{copy.convo.notFoundBody}</span>
				</div>
			</section>
		);
	}

	const title = dialogTitle({ chat, peer: view?.peer ?? peer ?? null }, copy);
	const botPeer = chat.type === "private" ? (view?.peer ?? peer ?? null) : null;
	const botId = botPeer?.isBot === true ? botPeer.id : 0;
	// A bot chat with no message yet: the bot cannot write until the user starts it (mockups/bots.html#bot-start).
	const notStarted =
		botId !== 0 &&
		window_?.status === "ready" &&
		window_.failure === null &&
		window_.keys.length === 0 &&
		!window_.hasOlder &&
		(view?.dialog.topSeq ?? 0) === 0;
	const kind = chatKind(chat, view?.peer ?? null, topics !== null);
	const admin = chat.myRole === "admin" || chat.myRole === "owner";
	const closedForMe = topic !== null && topic.closed && !admin;
	// A deleted account takes no messages (the server refuses them too).
	const peerDeleted = (view?.peer ?? peer)?.deleted === true;
	const sendable = canSend(chat) && !closedForMe && !peerDeleted;
	const mediaAllowed = sendable && canSendMedia(chat) && limits !== null && limits.uploadSizeMax > 0;
	// Files dragged anywhere over the chat go to the composer's tray when dropped.
	const dragHandlers = mediaAllowed
		? {
				onDragEnter: (event: DragEvent<HTMLElement>) => {
					if (!dragHasFiles([...event.dataTransfer.types])) return;
					event.preventDefault();
					dragDepth.current++;
					setDragging(event.dataTransfer.items.length);
				},
				onDragOver: (event: DragEvent<HTMLElement>) => {
					if (!dragHasFiles([...event.dataTransfer.types])) return;
					event.preventDefault();
					event.dataTransfer.dropEffect = "copy";
				},
				onDragLeave: () => {
					dragDepth.current = Math.max(0, dragDepth.current - 1);
					if (dragDepth.current === 0) setDragging(null);
				},
				onDrop: (event: DragEvent<HTMLElement>) => {
					if (!dragHasFiles([...event.dataTransfer.types])) return;
					event.preventDefault();
					dragDepth.current = 0;
					setDragging(null);
					addAttachments(chatId, effectiveTopic, [...event.dataTransfer.files]);
					event.currentTarget.querySelector<HTMLElement>(".composer .composer-field")?.focus();
				},
			}
		: {};
	return (
		<section className="convo" aria-label={topic?.title ?? title} {...dragHandlers}>
			{searching ? (
				<Suspense fallback={<header className="convo-head insearch" />}>
					<InChatSearch
						key={searchIn?.opened ?? 0}
						chatId={chatId}
						topicId={effectiveTopic}
						title={topic?.title ?? title}
						initialQuery={searchIn?.query ?? ""}
						onClose={() => setSearchIn(null)}
					/>
				</Suspense>
			) : (
				<header className="convo-head">
					{!compact && (
						<button type="button" className="icon-btn narrow-only" aria-label={copy.convo.backToList} onClick={() => navigate(paths.home)}>
							<Icon name="back" />
						</button>
					)}
					{topic !== null ? (
						<TopicIco topic={topic} size="sm" />
					) : (
						<ChatAvatar
							id={chatId}
							name={title}
							bot={kind === "bot"}
							saved={isSavedChat(chat, view?.peer ?? peer ?? null)}
							{...chatPhoto(chat, botPeer, isSavedChat(chat, view?.peer ?? peer ?? null))}
						/>
					)}
					{/* The title clicked: to the newest message, as Telegram does (keyboard users have the to-bottom button). */}
					<div className="title" role="presentation" onClick={() => store.scrollToNewest(chatId)}>
						<strong>{topic?.title ?? title}</strong>
						<Subtitle chat={chat} topic={topic} groupTitle={title} />
					</div>
					<button
						type="button"
						className="icon-btn"
						aria-label={topic !== null ? copy.topics.searchInTopic : copy.convo.searchInChat}
						onClick={() => openSearch("")}
					>
						<Icon name="search" />
					</button>
					{!compact && (
						<button
							type="button"
							className="icon-btn"
							data-ai-toggle
							aria-pressed={aiOpen}
							aria-label={copy.convo.ai}
							title={copy.convo.ai}
							onClick={() => (aiOpen ? ui.ai.set(null) : openAiPanel(ui, chatId))}
						>
							<AiMark name="agent" />
						</button>
					)}
					{!compact && isPictureInPictureSupported() && (
						<button type="button" className="icon-btn" aria-label={copy.convo.openCompact} onClick={() => void compactWindow.open({ chatId, topicId: effectiveTopic })}>
							<Icon name="pip" />
						</button>
					)}
					{compact && <CompactPinButton chatId={chatId} topicId={effectiveTopic} />}
					{!compact && (
						<button
							type="button"
							className="icon-btn"
							data-info-toggle
							aria-pressed={infoOpen}
							aria-label={topic !== null ? copy.topics.info : copy.convo.info}
							onClick={() => ui.toggleInfo()}
						>
							<Icon name="info" />
						</button>
					)}
				</header>
			)}
			{!chat.left && (topics === null || topic !== null) && ((view?.dialog.pinnedMessageCount ?? 0) > 0 || chat.pinnedSeq !== 0) && (
				<Suspense fallback={null}>
					<PinnedBar key={effectiveTopic} chat={chat} topicId={effectiveTopic} />
				</Suspense>
			)}
			<OfflineBanner chatId={chatId} />
			{botId !== 0 && (
				<Suspense fallback={null}>
					<BotNotRunningBanner botId={botId} chatId={chatId} />
				</Suspense>
			)}
			<MiniAppChipSlot place="top" />
			<BridgeDeliveryContext value={delivery}>
			<ChatSearchContext value={openSearch}>
				<MessageList
					// One list per chat and topic: its scroll position and what it
					// marked read never carry over to the next chat.
					key={`list:${chatId}:${effectiveTopic}`}
					chatId={chatId}
					topicId={effectiveTopic}
					topic={topic}
					chat={chat}
					dialog={view}
					empty={
						botId === 0 ? undefined : (
							<Suspense fallback={null}>
								<BotProfileCard botId={botId} chatId={chatId} />
							</Suspense>
						)
					}
				/>
			</ChatSearchContext>
			</BridgeDeliveryContext>
			<MiniAppChipSlot place="bar" />
			{selection !== null ? (
				// Selecting messages: the bar of what to do with them stands in for the composer.
				<Suspense fallback={null}>
					<SelectionBar selection={selection} />
				</Suspense>
			) : chat.left ? (
				<LeftBar chat={chat} />
			) : topic !== null && topic.closed && !admin ? (
				<div className="closed-bar" role="status">
					<Icon name="lock" small />
					{copy.topics.closedBar}
				</div>
			) : chat.type === "channel" && !admin ? (
				<ChannelBar chatId={chatId} />
			) : sendable && notStarted ? (
				<Suspense fallback={null}>
					<BotStartBar botId={botId} chatId={chatId} external={chat.externalApp !== undefined} />
				</Suspense>
			) : sendable ? (
				<>
					{delivery !== null && (
						<Suspense fallback={null}>
							<BridgeRefusals app={delivery.app} refused={delivery.refused} />
						</Suspense>
					)}
				<ChatComposer
					key={`${chatId}:${effectiveTopic}`}
					chatId={chatId}
					topicId={effectiveTopic}
					channel={chat.type === "channel"}
					label={chat.type === "channel" ? copy.composer.channelLabel : copy.composer.label(topic?.title ?? title)}
					placeholder={placeholderFor(chat, topic, title, copy, isSavedChat(chat, view?.peer ?? peer ?? null), delivery?.app ?? null)}
					media={canSendMedia(chat)}
					captionOnPhotoOnly={chat.externalApp === "zalo"}
					botId={botId}
					group={chat.type === "group"}
				/>
				</>
			) : (
				<div className="closed-bar" role="status">
					<Icon name="lock" small />
					{peerDeleted ? copy.convo.deletedPeer : chat.externalSource !== undefined ? copy.convo.syncedReadOnly(chat.externalSource === "telegram" ? "Telegram" : chat.externalSource) : copy.convo.readOnly}
				</div>
			)}
			<MessageMenu chat={chat} readOutboxMaxSeq={view?.dialog.readOutboxMaxSeq ?? 0} />
			<ViewerLayer chatId={chatId} />
			{dragging !== null && limits !== null && <DropZone count={dragging} maxBytes={limits.uploadSizeMax} />}
		</section>
	);
}

export function EmptyConversation() {
	"use no memo";
	const copy = useCopy();
	return (
		<section className="convo">
			<div className="empty">
				<Icon name="message" />
				<strong>{copy.convo.pick}</strong>
				<span>{copy.convo.pickBody}</span>
			</div>
		</section>
	);
}
