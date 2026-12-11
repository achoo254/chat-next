// The compact window (picture-in-picture): one chat, and a strip of the other
// chats with unread messages. It lives beside every screen, so going to
// Settings or another chat leaves it as it is when pinned. Unpinned, it shows
// the chat the page has open and picking a chat in the strip moves the page;
// pinned, it keeps its own chat and the strip moves only the window. The
// window has its own dialogs, menus and reply/edit state; the data is shared
// with the page.

// The React Compiler leaves this file alone: its memoization only grew the startup bundle (about 0.7 KB gzip
// for this file) and changed no timing in test/perf.
"use no memo";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { compactWindow, useCompactPin, useCompactWindow } from "../../compact/compact-window-store.ts";
import { LoaderScope } from "../../components/delayed-loader.tsx";
import { navigate, paths } from "../../router.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { dialogTitle } from "../data/format.ts";
import type { ListEntry } from "../data/store.ts";
import { useChat, useDialog, useListEntries, useServices, useUser } from "../data/services.tsx";
import { Conversation, EmptyConversation } from "./conversation.tsx";
import { DialogHost } from "./dialog-host.tsx";
import { ChatAvatar } from "./parts.tsx";
import { SurfaceContext, type Surface } from "./surface.ts";
import { Cell, chatPage, ComposerIntents, UiContext, useCell, type AiPanelRequest, type ComposerFill, type DialogRequest, type ListMenuTarget, type MenuTarget, type MessageSelection, type OpenMiniApp, type Ui } from "./ui-context.tsx";

/** Unread chats the strip shows; the rest are one click away in the page. */
const MAX_STRIP_CHATS = 8;

interface CompactWindowProps {
	/** The chat screen is the page's screen (it tells the core which chat is open). */
	onChatScreen: boolean;
}

/** Renders nothing until the compact window is open; mount it once, beside every screen. */
export function CompactWindow({ onChatScreen }: CompactWindowProps) {
	const pip = useCompactWindow();
	if (pip === null) return null;
	return <CompactContent pip={pip} onChatScreen={onChatScreen} />;
}

function CompactContent({ pip, onChatScreen }: CompactWindowProps & { pip: Window }) {
	const { source } = useServices();
	const page = useCell(chatPage);
	const pin = useCompactPin();
	const chatId = pin?.chatId ?? page?.chatId ?? 0;
	const topicId = pin !== null ? pin.topicId : (page?.topicId ?? 0);
	const pinnedChatId = pin?.chatId ?? 0;

	// Off the chat screen the core follows the pinned chat; the chat screen tells it otherwise.
	useEffect(() => {
		if (onChatScreen || pinnedChatId === 0) return;
		source.openChat(pinnedChatId).catch(() => undefined);
		return () => void source.openChat(0).catch(() => undefined);
	}, [source, onChatScreen, pinnedChatId]);

	// ⌥⇧P (Alt+Shift+P) pins the chat shown or unpins it, from the page or the window, on any screen.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			// The physical key: on macOS ⌥⇧P types a different character.
			if (event.code !== "KeyP" || !event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey || event.repeat) return;
			event.preventDefault();
			if (pin !== null) compactWindow.unpin();
			else if (chatId !== 0) compactWindow.pinChat({ chatId, topicId });
		};
		const documents = [document, pip.document];
		for (const target of documents) target.addEventListener("keydown", onKey);
		return () => {
			for (const target of documents) target.removeEventListener("keydown", onKey);
		};
	}, [pip, pin, chatId, topicId]);

	const surface = useMemo<Surface>(() => ({ document: pip.document, compact: true }), [pip]);
	// The AI panel shows in the chat screen: "/ai …" and «Đưa vào ô soạn tin» go through its cells, own ones elsewhere.
	const [own] = useState(() => ({ ai: new Cell<AiPanelRequest | null>(null), composerFill: new Cell<ComposerFill | null>(null) }));
	const ai = page?.ui.ai ?? own.ai;
	const composerFill = page?.ui.composerFill ?? own.composerFill;
	const [cells] = useState(() => ({
		dialog: new Cell<DialogRequest | null>(null),
		selection: new Cell<MessageSelection | null>(null),
		menu: new Cell<MenuTarget | null>(null),
		listMenu: new Cell<ListMenuTarget | null>(null),
		miniApp: new Cell<OpenMiniApp | null>(null),
		intents: new ComposerIntents(),
	}));
	const ui = useMemo<Ui>(
		() => ({
			...cells,
			ai,
			composerFill,
			// The compact window has no chat list or info column.
			focusSearch: () => undefined,
			toggleInfo: () => undefined,
		}),
		[cells, ai, composerFill],
	);
	return createPortal(
		<SurfaceContext value={surface}>
			<UiContext value={ui}>
				<div className="app compact no-info has-chat">
					<UnreadStrip activeChatId={chatId} pinned={pin !== null} />
					{chatId === 0 ? (
						<EmptyConversation />
					) : (
						<LoaderScope>
							<Conversation chatId={chatId} topicId={topicId} infoOpen={false} />
						</LoaderScope>
					)}
				</div>
				<DialogHost />
			</UiContext>
		</SurfaceContext>,
		pip.document.body,
	);
}

function UnreadStrip({ activeChatId, pinned }: { activeChatId: number; pinned: boolean }) {
	const copy = useCopy();
	const entries = useListEntries();
	const unread = entries.filter((entry) => entry.unread && !entry.muted && entry.chatId !== activeChatId).slice(0, MAX_STRIP_CHATS);
	if (unread.length === 0) return null;
	return (
		<nav className="compact-strip" aria-label={copy.convo.compactUnread}>
			{unread.map((entry) => (
				<UnreadChip key={entry.chatId} entry={entry} pinned={pinned} />
			))}
		</nav>
	);
}

function UnreadChip({ entry, pinned }: { entry: ListEntry; pinned: boolean }) {
	const copy = useCopy();
	const chat = useChat(entry.chatId);
	const view = useDialog(entry.chatId);
	const peer = useUser(chat?.type === "private" ? chat.peerUserId : 0);
	if (chat == null) return null;
	const title = dialogTitle({ chat, peer: view?.peer ?? peer ?? null }, copy);
	return (
		<button type="button" className="compact-chip" title={title} onClick={() => (pinned ? compactWindow.pinChat({ chatId: entry.chatId, topicId: 0 }) : navigate(paths.chat(entry.chatId)))}>
			<ChatAvatar id={entry.chatId} name={title} size="sm" bot={entry.kind === "bot"} saved={entry.saved} />
			<span>{title}</span>
		</button>
	);
}
