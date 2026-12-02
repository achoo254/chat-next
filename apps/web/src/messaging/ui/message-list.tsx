// The message list of a chat or topic. It holds a sliding window of at most
// ~120 messages (ChatStore): scrolling up prepends older pages, scrolling
// down after a jump appends newer ones. Browser scroll anchoring is off
// (overflow-anchor: none); the list restores the position of the first
// visible message itself after a prepend. Floating buttons go to the newest
// message and, while someone's mention of you is unread, to that message.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { Chat, DialogView } from "@achoo254/chat-core";
import { useLoader } from "../../components/delayed-loader.tsx";
import { Icon } from "../../components/icon.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { countLabel, dayLabel, sameDay } from "../data/format.ts";
import { useBackendValue, useServices, useWindow } from "../data/services.tsx";
import type { Topic } from "../data/pending-backend.ts";
import type { ChatStore, WindowItem } from "../data/store.ts";
import { flashRow } from "./focus-flash.ts";
import { MessageItem } from "./message-item.tsx";
import { itemDate, joinsRun, RUN_GAP_S } from "./message-runs.ts";
import { pendingTopics } from "../media/media-state.ts";
import { mentionsSelf, ownUsernameIn } from "./rich-text.tsx";
import { useSurface, useSurfaceVisible } from "./surface.ts";
import { useTypingText } from "./typing.ts";

// The pure run helpers live in message-runs.ts so other screens can use them without loading this file.
export { joinsRun, RUN_GAP_S };

const EDGE_PX = 240;
const BOTTOM_PX = 48;

interface MessageListProps {
	chatId: number;
	/** 0: the whole chat; otherwise only this topic's messages. */
	topicId: number;
	/** The open forum topic (its own read position); null outside forums. */
	topic: Topic | null;
	chat: Chat | null;
	dialog: DialogView | undefined;
	/** Shown in place of the messages while the chat has none (a bot's profile before it is started). */
	empty?: ReactNode;
}

/** What groups an item into an album: grouped_id of a message, the outbox entry of a pending album; "" for none. */
function albumOf(item: WindowItem | undefined): string {
	if (item === undefined) return "";
	if (item.kind === "pending") return item.pending.albumId === undefined ? "" : `p${item.pending.albumId}`;
	const message = item.message;
	if (message.groupedId === 0 || message.recalled || message.action !== null) return "";
	return `g${message.fromId}:${message.groupedId}`;
}

/** List rows: one per message, an album's consecutive messages in one row (keyed by its first). */
/**
 * Puts the hovered message's quick actions beside its bubble when the list
 * has room for them there, otherwise above it (styles: .msg-actions).
 */
function placeQuickActions(event: PointerEvent<HTMLDivElement>): void {
	const msg = (event.target as Element).closest<HTMLElement>(".msg");
	const actions = msg?.querySelector<HTMLElement>(".msg-actions");
	const bubble = actions?.parentElement;
	if (msg === null || msg === undefined || actions === null || actions === undefined || bubble === null || bubble === undefined) return;
	const list = event.currentTarget.getBoundingClientRect();
	const box = bubble.getBoundingClientRect();
	const room = msg.classList.contains("mine") ? box.left - list.left : list.left + event.currentTarget.clientWidth - box.right;
	msg.dataset.actions = room >= actions.offsetWidth + 20 ? "beside" : "above";
}

export function groupRows(keys: readonly string[], itemOf: (key: string) => WindowItem | undefined): { key: string; keys: string[] }[] {
	const rows: { key: string; keys: string[]; album: string }[] = [];
	for (const key of keys) {
		const album = albumOf(itemOf(key));
		const last = rows[rows.length - 1];
		if (album !== "" && last !== undefined && last.album === album) last.keys.push(key);
		else rows.push({ key, keys: [key], album });
	}
	return rows.map(({ key, keys: members }) => ({ key, keys: members }));
}

/**
 * The row the unread divider sits above: the first incoming message from
 * `from` on. Once the reader has answered below it (a message of theirs,
 * sent or still pending) the divider has done its job: "" then, and when
 * there is none.
 */
export function dividerRow(rows: readonly { key: string }[], itemOf: (key: string) => WindowItem | undefined, from: number, selfId: number): string {
	if (from === 0) return "";
	let found = "";
	for (const { key } of rows) {
		const item = itemOf(key);
		if (found === "") {
			if (item?.kind === "message" && item.message.seq >= from && item.message.fromId !== selfId) found = key;
		} else if (item?.kind === "pending" || (item?.kind === "message" && item.message.fromId === selfId)) {
			return "";
		}
	}
	return found;
}

/**
 * The newest message the reader sees: the last one whose first half (or
 * first half screen, for a tall one) is inside the list's visible area.
 */
function newestShown(element: HTMLElement): number {
	const view = element.getBoundingClientRect();
	let newest = 0;
	for (const node of element.querySelectorAll<HTMLElement>("[data-seq]")) {
		const rect = node.getBoundingClientRect();
		if (rect.top + Math.min(rect.height, view.height) / 2 > view.bottom) break;
		newest = Math.max(newest, Number(node.dataset.seq));
	}
	return newest;
}

/** The messages the reader sees: those whose first half (or first half screen, for a tall one) is inside the list's visible area. */
function shownSeqs(element: HTMLElement): Set<number> {
	const view = element.getBoundingClientRect();
	const seqs = new Set<number>();
	for (const node of element.querySelectorAll<HTMLElement>("[data-seq]")) {
		const rect = node.getBoundingClientRect();
		const middle = rect.top + Math.min(rect.height, view.height) / 2;
		if (middle > view.bottom) break;
		if (middle >= view.top) seqs.add(Number(node.dataset.seq));
	}
	return seqs;
}

/**
 * The first unread message in the window that mentions you or replies to
 * you; 0 when it is outside the window (the caller loads around the first
 * unread message, where the next press finds it).
 */
function firstMention(store: ChatStore, chatId: number, readInbox: number, self: { id: number; username: string }): number {
	const own = new Set<number>();
	for (const item of store.items(chatId)) {
		if (item.kind !== "message") continue;
		const message = item.message;
		if (message.fromId === store.selfId) {
			own.add(message.seq);
			continue;
		}
		if (message.seq <= readInbox) continue;
		if (mentionsSelf(message.text, message.entities, self.id, self.username) || own.has(message.replyToSeq)) return message.seq;
	}
	return 0;
}

/**
 * Places the view of a chat just opened, or jumped in: back where the reader
 * left it scrolled up (as Telegram does; a jump goes first), else at the
 * jumped-to message, else with the unread divider at the top, else at the
 * newest message. Returns the message or divider it placed at, if any.
 */
function place(element: HTMLElement, focusSeq: number, kept: { seq: number; offset: number } | undefined): HTMLElement | null {
	const keptNode = focusSeq !== 0 || kept === undefined ? null : element.querySelector<HTMLElement>(`[data-key][data-seq="${kept.seq}"]`);
	if (kept !== undefined && keptNode !== null) {
		element.scrollTop = keptNode.offsetTop - kept.offset;
		return keptNode;
	}
	const target =
		focusSeq !== 0 ? element.querySelector<HTMLElement>(`[data-seq="${focusSeq}"]`) : element.querySelector<HTMLElement>(".unread-div");
	if (target !== null) {
		element.scrollTop = Math.max(0, target.offsetTop - (focusSeq !== 0 ? element.clientHeight / 3 : 8));
		return target;
	}
	element.scrollTop = element.scrollHeight;
	return null;
}

export function MessageList({ chatId, topicId, topic, chat, dialog, empty }: MessageListProps) {
	const copy = useCopy();
	const { locale } = useI18n();
	const { store, source, backend, self, remote } = useServices();
	const window_ = useWindow(chatId);
	// Under the newest message, with names even in a private chat (mockups/chat.html #app).
	const typing = useTypingText(chatId, true, chat?.forum === true ? topicId : null);
	// A message's topic is known once the forum's topics are loaded.
	const topicsLoaded = useBackendValue((pending) => pending.topics(chatId) !== null);
	const scroller = useRef<HTMLDivElement>(null);
	/** The first visible row as the last scroll left it: where its top was in the list, so a later change of layout above it shows as how far that top moved. */
	const anchor = useRef<{ key: string; top: number } | null>(null);
	// The first message on screen: where the reader is, kept when the chat is left scrolled up.
	const keptRow = useRef<{ seq: number; offset: number } | null>(null);
	const stick = useRef(true);
	const positioned = useRef("");
	// The view still shows where it was placed: the reader has not scrolled it since.
	const pinned = useRef(false);
	// Where the placement left the view: a scroll to anywhere else (by the reader, however) ends it.
	const placedTop = useRef(0);
	const lastRead = useRef(0);
	const [atBottom, setAtBottom] = useState(true);
	// Newest message on screen; messages are read as they come into view.
	const [shownSeq, setShownSeq] = useState(0);
	const visible = useSurfaceVisible();
	// A topic's divider: where its own reading stood when it was opened.
	const [topicUnreadFrom] = useState(() => (topic !== null && topic.unreadCount > 0 ? topic.readInboxMaxSeq + 1 : 0));
	const [focused, setFocused] = useState<string | null>(null);

	const allKeys = (window_?.keys ?? []).filter((key) => {
		if (topicId === 0 || !topicsLoaded) return topicId === 0;
		const item = store.item(chatId, key);
		// Media sends to a topic show there while they upload (text sends to topics are not queued).
		if (item?.kind === "pending") return pendingTopics.get(item.pending.randomId) === topicId;
		return item?.kind === "message" && backend.messageTopic(item.message) === topicId;
	});
	const groups = groupRows(allKeys, (key) => store.item(chatId, key));
	// One row per message or album: keyboard moves between rows.
	const keys = groups.map((group) => group.key);
	const loader = useLoader(window_ === undefined || (window_.status === "loading" && keys.length === 0), copy.common.loading);
	const lastKey = keys[keys.length - 1] ?? "";
	const unreadFrom = topic !== null ? topicUnreadFrom : (window_?.unreadFromSeq ?? 0);
	const readOutbox = dialog?.dialog.readOutboxMaxSeq ?? 0;
	const tabKey = focused !== null && keys.includes(focused) ? focused : lastKey;

	// Keep the view where the reader left it whenever the window changes.
	useLayoutEffect(() => {
		const element = scroller.current;
		if (element === null || window_ === undefined || window_.status !== "ready") return;
		setShownSeq(newestShown(element));
		// Every opening and every jump places the view once.
		const placement = `${window_.openings}:${window_.focusToken}`;
		if (positioned.current !== placement) {
			positioned.current = placement;
			const target = place(element, window_.focusSeq, store.position(chatId, topicId));
			if (target !== null && window_.focusSeq !== 0) flashRow(target);
			pinned.current = true;
			placedTop.current = element.scrollTop;
			// Whether the newest message is on screen decides marking as read.
			const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < BOTTOM_PX;
			stick.current = bottom;
			setAtBottom(bottom && window_.live);
			return;
		}
		if (stick.current && window_.live) {
			element.scrollTop = element.scrollHeight;
			return;
		}
		const saved = anchor.current;
		if (saved === null) return;
		const node = element.querySelector<HTMLElement>(`[data-key="${saved.key}"]`);
		if (node === null) return;
		// Only what moved the row in the list is undone, not the reader's own scrolling since the last scroll event
		// (a trackpad's momentum): putting the old offset back made the list jump back a frame at every update.
		const moved = node.offsetTop - saved.top;
		if (moved === 0) return;
		saved.top = node.offsetTop;
		element.scrollTop += moved;
	}, [window_, keys.length, lastKey, typing, store, chatId, topicId]);

	// The reader went to the newest message by a request (the row clicked again, the to-bottom button):
	// the position kept from an earlier scroll up is out of date, so the chat does not open back there.
	const forgetPosition = () => {
		keptRow.current = null;
		store.rememberPosition(chatId, topicId, null);
	};

	// The open chat's row clicked again (as Telegram does): to the newest message,
	// once the window is live. The token seen at mount is not a request.
	const seenNewest = useRef<number | null>(null);
	useLayoutEffect(() => {
		const element = scroller.current;
		if (element === null || window_ === undefined || window_.status !== "ready") return;
		if (seenNewest.current === null) {
			seenNewest.current = window_.newestToken;
			return;
		}
		if (seenNewest.current === window_.newestToken || !window_.live) return;
		seenNewest.current = window_.newestToken;
		stick.current = true;
		pinned.current = false;
		element.scrollTop = element.scrollHeight;
		setAtBottom(true);
		keptRow.current = null;
		store.rememberPosition(chatId, topicId, null);
	}, [window_, store, chatId, topicId]);

	// Leaving the chat: remembered where the reader was unless at the newest message (then it opens at the first unread, or at the newest).
	const live = useRef(false);
	useLayoutEffect(() => {
		live.current = window_?.live === true;
	});
	useLayoutEffect(
		() => () => {
			const at = keptRow.current;
			// Not scrolled in this mount (the list came and went while opening): what was kept stays.
			if (at === null) return;
			const atNewest = stick.current && live.current;
			store.rememberPosition(chatId, topicId, atNewest ? null : at);
		},
		[store, chatId, topicId],
	);

	// Bubbles grow after the view is placed (buttons and media whose code
	// loads later, a side panel narrowing the list): until the reader
	// scrolls, the placement holds, so the unread messages show in full.
	const reflow = useRef<() => void>(() => {});
	useLayoutEffect(() => {
		reflow.current = () => {
			const element = scroller.current;
			if (element === null || window_?.status !== "ready") return;
			if (stick.current && window_.live) element.scrollTop = element.scrollHeight;
			else if (pinned.current) {
				place(element, window_.focusSeq, store.position(chatId, topicId));
				placedTop.current = element.scrollTop;
			}
		};
	});
	const mounted = loader === null && window_ !== undefined;
	useEffect(() => {
		const element = scroller.current;
		if (!mounted || element === null || typeof ResizeObserver === "undefined") return;
		const resized = new ResizeObserver(() => reflow.current());
		resized.observe(element);
		for (const row of element.children) resized.observe(row);
		const rows = new MutationObserver((records) => {
			for (const record of records) {
				for (const node of record.addedNodes) if (node instanceof Element) resized.observe(node);
				for (const node of record.removedNodes) if (node instanceof Element) resized.unobserve(node);
			}
		});
		rows.observe(element, { childList: true });
		return () => {
			resized.disconnect();
			rows.disconnect();
		};
	}, [mounted]);
	// Scrolling by the reader (wheel, touch, keys, the scrollbar) ends the placement.
	const unpin = () => {
		pinned.current = false;
	};

	const onScroll = () => {
		const element = scroller.current;
		if (element === null || window_ === undefined) return;
		// Moved away from the placement by something else than the placement (a scrollbar drag, a scroll from code).
		if (pinned.current && Math.abs(element.scrollTop - placedTop.current) > 1) unpin();
		const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
		stick.current = fromBottom < BOTTOM_PX;
		setAtBottom(stick.current && window_.live);
		const first = [...element.querySelectorAll<HTMLElement>("[data-key]")].find(
			(node) => node.offsetTop + node.offsetHeight > element.scrollTop,
		);
		anchor.current = first === undefined ? null : { key: first.dataset.key ?? "", top: first.offsetTop };
		// The first message on screen (a day or the unread divider is no message), remembered when the chat is left.
		const firstMessage = [...element.querySelectorAll<HTMLElement>("[data-key][data-seq]")].find((node) => node.offsetTop + node.offsetHeight > element.scrollTop);
		keptRow.current = firstMessage === undefined ? null : { seq: Number(firstMessage.dataset.seq), offset: firstMessage.offsetTop - element.scrollTop };
		setShownSeq(newestShown(element));
		if (element.scrollTop < EDGE_PX && window_.hasOlder) store.loadOlder(chatId);
		if (fromBottom < EDGE_PX && window_.hasNewer) store.loadNewer(chatId);
	};

	// This view's reading: the chat's, or in a forum the open topic's own.
	const readInbox = topic !== null ? topic.readInboxMaxSeq : (dialog?.dialog.readInboxMaxSeq ?? 0);
	const topSeq = topic !== null ? topic.topSeq : (dialog?.dialog.topSeq ?? 0);
	const reading = visible && window_?.status === "ready";
	const atNewest = atBottom && window_?.live === true;
	// The newest message on screen in a chat: the store reads what arrives
	// at once, so no unread badge shows in between (not for forum topics,
	// whose counts are their own).
	const liveRead = reading && atNewest && topicId === 0 && chat?.forum !== true;
	const viewer = useSurface().compact ? "compact" : "page";
	useEffect(() => {
		store.setLiveRead(chatId, liveRead, viewer);
		return () => store.setLiveRead(chatId, false, viewer);
	}, [store, chatId, liveRead, viewer]);
	// Otherwise messages are read as they come into view, in a visible tab.
	useEffect(() => {
		if (!reading || liveRead) return;
		const target = atNewest ? Math.max(topSeq, shownSeq) : shownSeq;
		if (target <= readInbox || target <= lastRead.current) return;
		lastRead.current = target;
		store.noteRead(chatId, target);
		const done = topicId !== 0 ? backend.readTopic(chatId, topicId, target) : source.markRead(chatId, target);
		done.catch(() => {
			lastRead.current = 0;
		});
	}, [reading, liveRead, atNewest, shownSeq, topSeq, readInbox, chatId, topicId, source, backend, store]);

	// A mention of you is seen once its message is on screen, as in Telegram, not only when
	// the "@" button opens it: the server's list of the unseen ones is asked whenever their
	// count moves, and those that come into view are marked seen.
	const unseenMentions = topic !== null ? topic.unreadMentions : (dialog?.dialog.unreadMentionsCount ?? 0);
	const [mentionSeqs, setMentionSeqs] = useState<readonly number[]>([]);
	// Those already marked seen from this list, so a scroll does not mark them again.
	const markedMentions = useRef(new Set<number>());
	useEffect(() => {
		if (!reading || unseenMentions === 0) return;
		let current = true;
		remote.unreadMentions(chatId, topicId).then(
			(seqs) => {
				if (!current) return;
				markedMentions.current.clear();
				setMentionSeqs(seqs);
			},
			() => undefined,
		);
		return () => {
			current = false;
		};
	}, [reading, unseenMentions, chatId, topicId, remote]);
	useEffect(() => {
		const element = scroller.current;
		if (!reading || unseenMentions === 0 || element === null) return;
		const onScreen = shownSeqs(element);
		const seen = mentionSeqs.filter((seq) => onScreen.has(seq) && !markedMentions.current.has(seq));
		if (seen.length === 0) return;
		for (const seq of seen) markedMentions.current.add(seq);
		remote.readMentions(chatId, seen).catch(() => {
			for (const seq of seen) markedMentions.current.delete(seq);
		});
	}, [reading, unseenMentions, mentionSeqs, shownSeq, chatId, remote]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		unpin();
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		const current = (event.target as HTMLElement).closest<HTMLElement>("[data-key]");
		if (current === null || current !== event.target) return;
		const index = keys.indexOf(current.dataset.key ?? "");
		const next = keys[index + (event.key === "ArrowUp" ? -1 : 1)];
		if (next === undefined) return;
		event.preventDefault();
		setFocused(next);
		scroller.current?.querySelector<HTMLElement>(`[data-key="${next}"]`)?.focus();
	};

	if (loader !== null || window_ === undefined) {
		return (
			<div className="messages" aria-busy="true">
				{loader}
			</div>
		);
	}

	const now = new Date();
	const rows: ReactNode[] = [];
	let previousDate = 0;
	const divider = dividerRow(groups, (key) => store.item(chatId, key), unreadFrom, store.selfId);
	const items = groups.map(({ key }) => store.item(chatId, key));
	groups.forEach(({ key, keys: members }, index) => {
		const item = items[index];
		const next = groups[index + 1];
		// The unread divider breaks a run like a day does.
		const runPrev = key !== divider && joinsRun(items[index - 1], item, store.selfId);
		const runNext = next !== undefined && next.key !== divider && joinsRun(item, items[index + 1], store.selfId);
		const date = itemDate(item);
		if (date !== 0 && (previousDate === 0 || !sameDay(previousDate, date))) {
			rows.push(
				<span className="day" key={`d${key}`}>
					{dayLabel(date, now, locale, copy)}
				</span>,
			);
		}
		previousDate = date || previousDate;
		if (key === divider) {
			rows.push(
				<div className="unread-div" role="separator" key="unread">
					{topicId !== 0 ? copy.convo.unreadDividerTopic : copy.convo.unreadDivider}
				</div>,
			);
		}
		rows.push(
			<MessageItem
				key={key}
				chatId={chatId}
				itemKey={key}
				albumKeys={members.length > 1 ? members.join(",") : ""}
				chat={chat}
				readOutboxMaxSeq={readOutbox}
				tabbable={key === tabKey}
				runPrev={runPrev}
				runNext={runNext}
			/>,
		);
	});

	const unread = topic !== null ? topic.unreadCount : (dialog?.dialog.unreadCount ?? 0);
	const mentions = topicId === 0 ? (dialog?.dialog.unreadMentionsCount ?? 0) : 0;
	const toMention = () => {
		stick.current = false;
		// The server keeps which mentions you have not seen (a mention stays unread until
		// its message is shown, as in Telegram); the oldest is opened and so read.
		remote.unreadMentions(chatId, topicId).then(
			(seqs) => {
				const seq = seqs[0];
				if (seq === undefined) return;
				store.openWindow(chatId, seq);
				remote.readMentions(chatId, [seq]).catch(() => undefined);
			},
			() => {
				// Offline: the unread messages of the window that mention you.
				const from = unreadFrom !== 0 ? unreadFrom : readInbox + 1;
				const seq = firstMention(store, chatId, from - 1, { id: self.id, username: ownUsernameIn(chat?.externalApp, self.username) });
				store.openWindow(chatId, seq !== 0 ? seq : from);
			},
		);
	};
	return (
		<div className="messages-wrap">
			{/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- arrow keys pressed on a focused message bubble here to move between messages */}
			<div
				className="messages"
				ref={scroller}
				onScroll={onScroll}
				onWheel={unpin}
				onTouchStart={unpin}
				onPointerDown={unpin}
				onPointerOver={placeQuickActions}
				onKeyDown={onKeyDown}
				onFocus={(event) => {
					const key = (event.target as HTMLElement).dataset.key;
					if (key !== undefined) setFocused(key);
				}}
				role="log"
				aria-label={copy.convo.messages}
				aria-live="polite"
				aria-relevant="additions"
			>
				{window_.loadingOlder && (
					<span className="system">
						<span className="spin" aria-hidden="true" />
					</span>
				)}
				{window_.failure === "permanent" && keys.length === 0 && chat?.left !== true ? (
					// Refused by the server, not a network problem: retrying cannot help.
					<div className="banner error" role="alert">
						<Icon name="alert" small />
						<span className="grow">{copy.convo.refused}</span>
					</div>
				) : window_.failure !== null && keys.length === 0 && chat?.left !== true ? (
					<div className="banner error" role="alert">
						<Icon name="alert" small />
						<span className="grow">{copy.convo.loadFailed}</span>
						<button type="button" className="btn btn-sm" onClick={() => store.openWindow(chatId)}>
							{copy.common.retry}
						</button>
					</div>
				) : keys.length === 0 && topicId !== 0 ? (
					<span className="system">{copy.topics.empty}</span>
				) : keys.length === 0 && empty !== undefined ? (
					empty
				) : (
					rows
				)}
				{window_.live && typing !== "" && <span className="typing">{typing}</span>}
			</div>
			<div className="jump-stack">
				{mentions > 0 && (
					<button type="button" className="to-bottom to-mention" aria-label={copy.convo.toMention(mentions)} onClick={toMention}>
						@<span className="badge">{countLabel(mentions)}</span>
					</button>
				)}
				{!atBottom && (
					<button
						type="button"
						className="to-bottom"
						aria-label={copy.convo.toBottom(unread)}
						onClick={() => {
							stick.current = true;
							setAtBottom(true);
							forgetPosition();
							if (window_.live) {
								const element = scroller.current;
								if (element !== null) element.scrollTop = element.scrollHeight;
							} else store.jumpToNewest(chatId);
						}}
					>
						<Icon name="arrow-down" />
						{unread > 0 && <span className="badge">{countLabel(unread)}</span>}
					</button>
				)}
			</div>
		</div>
	);
}
