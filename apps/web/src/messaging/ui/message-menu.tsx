// Message actions (mockups/chat.html#context-menu): a popover that opens right
// where it was asked for (the pointer, or the message's "…" / "Thả cảm xúc"
// button) with the "Thả cảm xúc" row over the menu. It opens below that spot,
// above it when there is no room below, and otherwise moves up as far as it
// must to show every action; only in a window shorter than the menu do the
// actions scroll, inside the menu. Opened by right
// click, long press, the keyboard or the message's buttons; Esc or a click
// outside closes it. The + at the end of the reaction row (or the message's
// emoji button) shows the full emoji panel (#emoji-picker). Your own messages
// offer "Thu hồi" (for everyone) and "Xoá ở phía tôi"; other people's only
// "Xoá ở phía tôi"; a recalled message only "Xoá ở phía tôi", without the
// reaction row. On a phone (the stylesheet's touch breakpoint) the message is
// lifted instead (Telegram): the screen blurs, a copy of the message floats
// from its place (up or down only as far as the reaction row and the menu need
// to fit) and sinks back to it when the menu closes.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Chat, StoredMessage } from "@achoo254/chat-core";
import { Icon, type IconName } from "../../components/screen-icons.tsx";
import { Glyph, type GlyphName } from "./glyphs.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { gifsHiddenFrom, setGifsHiddenFrom } from "../data/device-settings.ts";
import { dialogTitle, isSavedChat, quoteText } from "../data/format.ts";
import { pinnedLists } from "../data/pinned.ts";
import { Permission, type Limits } from "../data/remote.ts";
import { useItem, useServices, useUser } from "../data/services.tsx";
import { quickReactions, reactionTaken } from "./bridge-reactions.ts";
import { isReactionRefused } from "./reaction-refused.ts";
import { EmojiPicker } from "./emoji-picker.tsx";
import { isGifOrSticker } from "../media/box.ts";
import { canCopyImage, copyImage } from "../media/copy-image.ts";
import { MessageBubble, PendingBubble } from "./message-item.tsx";
import { copyText } from "./parts.tsx";
import { quoteFrom, selectedTextIn } from "./selected-quote.ts";
import { albumSeqs, startSelection } from "./selection-actions.ts";
import { openAiPanel, useUi, type MenuAnchor } from "./ui-context.tsx";
import { putQuickCommand } from "./quick-commands.ts";
import { useKbAccess } from "../../kb/kb-gate.ts";
import { requestKbSave } from "../../kb/kb-save-host.tsx";

/** The files Knowledge keeps (kb.proto SaveKbFromMessage); a message with another file saves its text only. */
const KB_FILE = /\.(?:pdf|docx|xlsx|pptx|md)$/i;

// The quick reaction row rides in this chunk, so a message loads no extra chunk for it.
export { default as ReactionBar } from "./reaction-bar.tsx";

export function canPin(chat: Chat | null): boolean {
	if (chat === null) return false;
	if (chat.type === "private" || chat.type === "secret") return true;
	if (chat.myRole === "admin" || chat.myRole === "owner") return true;
	return chat.type === "group" && (chat.myPermissions & Permission.pinMessages) !== 0;
}

/** "Who read it": own messages in groups within the size and age the server allows. */
function canSeeReaders(message: StoredMessage, chat: Chat | null, selfId: number, limits: Limits | null): boolean {
	if (chat?.type !== "group" || message.fromId !== selfId || limits === null) return false;
	if (limits.readReceiptsMemberMax > 0 && chat.memberCount > limits.readReceiptsMemberMax) return false;
	return limits.readReceiptsMaxAge === 0 || Date.now() / 1000 - message.date <= limits.readReceiptsMaxAge;
}

function canEdit(message: StoredMessage, selfId: number, limits: Limits | null): boolean {
	if (message.fromId !== selfId || message.text === "" || message.forward !== null || message.action !== null) return false;
	// A shared place or contact has no caption to edit (the server refuses it).
	if (message.location !== undefined || message.contact !== undefined) return false;
	if (limits === null || limits.editTimeLimit === 0) return true;
	return Date.now() / 1000 - message.date <= limits.editTimeLimit;
}

interface MenuEntry {
	readonly label: string;
	readonly icon: IconName | { readonly glyph: GlyphName };
	readonly run: () => void;
	readonly danger?: boolean;
	readonly separated?: boolean;
}

interface MenuLayerProps {
	chatId: number;
	itemKey: string;
	chat: Chat | null;
	/** Open on the emoji panel instead of the menu. */
	picker: boolean;
	/** The picture or file it was opened on, which in an album may be another message than `itemKey`; 0 for none. */
	mediaSeq: number;
	anchor: MenuAnchor;
	readOutboxMaxSeq: number;
}

/** Gap kept between the popover and the spot it opened from, and from the edges of the area. */
const GAP_PX = 4;
const EDGE_PX = 8;

/**
 * Places the popover at `anchor`: below it, above it when it would pass the
 * bottom of the window, and when neither side fits, against the bottom edge,
 * so no action is cut off. Kept inside the window sideways. A button's popover
 * lines up with the button's start edge (end edge on your own messages).
 */
function place(element: HTMLElement, anchor: MenuAnchor, mine: boolean): void {
	const width = element.offsetWidth;
	const height = element.offsetHeight;
	const below = anchor.bottom + GAP_PX;
	const above = anchor.top - GAP_PX - height;
	const lowest = window.innerHeight - height - EDGE_PX;
	let top = below;
	if (below > lowest) top = above >= EDGE_PX ? above : Math.max(EDGE_PX, lowest);
	element.style.top = `${top}px`;
	const button = anchor.left !== anchor.right;
	const left = button && mine ? anchor.right - width : anchor.left;
	element.style.left = `${Math.max(EDGE_PX, Math.min(left, window.innerWidth - width - EDGE_PX))}px`;
}

/** The touch layout of the stylesheet (messaging.css): the message is lifted rather than a popover opened. */
const TOUCH_QUERY = "(max-width: 760px), (pointer: coarse)";
/** How long the lifted message takes to settle back; matches the transition in messaging.css. */
const LEAVE_MS = 200;

/** The least of a long message still shown when it gives up height to the menu. */
const LIFTED_MESSAGE_MIN_PX = 72;

/**
 * Places the lifted stack so the message copy sits exactly over the original,
 * and sets --lift: how far the stack floats (vertically) to keep the reaction
 * row and the menu inside the window, clear of the status bar and the home
 * indicator (the layer's padding). A message too long to leave the menu room
 * shows its start only; past that, the actions scroll inside the menu.
 */
function placeLifted(stack: HTMLElement, from: DOMRect, mine: boolean): void {
	const message = stack.querySelector<HTMLElement>(".ctx-message");
	const layer = stack.parentElement === null ? null : getComputedStyle(stack.parentElement);
	const ceiling = EDGE_PX + (Number.parseFloat(layer?.paddingTop ?? "") || 0);
	const floor = window.innerHeight - EDGE_PX - (Number.parseFloat(layer?.paddingBottom ?? "") || 0);
	stack.style.maxHeight = "";
	if (message !== null) {
		message.style.maxHeight = "";
		message.classList.remove("clipped");
		const over = stack.offsetHeight - (floor - ceiling);
		if (over > 0 && message.offsetHeight > LIFTED_MESSAGE_MIN_PX) {
			message.style.maxHeight = `${Math.max(LIFTED_MESSAGE_MIN_PX, message.offsetHeight - over)}px`;
			message.classList.add("clipped");
		}
	}
	stack.style.maxHeight = `${floor - ceiling}px`;
	const copyTop = message?.offsetTop ?? 0;
	const width = stack.offsetWidth;
	const height = stack.offsetHeight;
	const top = from.top - copyTop;
	const floating = Math.max(ceiling, Math.min(top, floor - height));
	const left = mine ? from.right - width : from.left;
	stack.style.left = `${Math.max(EDGE_PX, Math.min(left, window.innerWidth - width - EDGE_PX))}px`;
	stack.style.top = `${top}px`;
	stack.style.setProperty("--lift", `${floating - top}px`);
}

export default function MenuLayer({ chatId, itemKey, chat, picker, mediaSeq, anchor, readOutboxMaxSeq }: MenuLayerProps) {
	const copy = useScreensCopy();
	const ui = useUi();
	const { store, source, remote, backend, toasts, self, drafts, transport } = useServices();
	const kbAccess = useKbAccess(transport, self.id);
	const pins = pinnedLists(store);
	const item = useItem(chatId, itemKey);
	// The text selected inside this message when the menu opened (a right click keeps it).
	const [picked] = useState(() => selectedTextIn(itemKey));
	const author = useUser(item?.kind === "message" && item.message.fromId !== store.selfId ? item.message.fromId : 0);
	const menu = useRef<HTMLDivElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	const [limits, setLimits] = useState<Limits | null>(null);
	const [more, setMore] = useState(picker);
	// Lifted layout: where the message is on screen when the menu opens; null for the popover.
	const from = useMemo(() => {
		if (typeof window.matchMedia !== "function" || !window.matchMedia(TOUCH_QUERY).matches) return null;
		return document.querySelector<HTMLElement>(`.messages [data-key="${itemKey}"]`)?.getBoundingClientRect() ?? null;
	}, [itemKey]);
	const stack = useRef<HTMLDivElement>(null);
	const [phase, setPhase] = useState<"enter" | "open" | "leave">("enter");
	const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	useEffect(() => {
		let active = true;
		remote.limits().then(
			(value) => {
				if (active) setLimits(value);
			},
			() => undefined,
		);
		return () => {
			active = false;
		};
	}, [remote]);

	useEffect(() => {
		if (from !== null) return;
		const onDown = (event: PointerEvent) => {
			if (pop.current !== null && event.target instanceof Node && !pop.current.contains(event.target)) ui.menu.set(null);
		};
		document.addEventListener("pointerdown", onDown);
		return () => document.removeEventListener("pointerdown", onDown);
	}, [ui, from]);

	// Lifted: one frame at the message's place, then the float and the fade-in (and clear a pending leave on unmount).
	useEffect(() => {
		if (from === null) return;
		const frame = requestAnimationFrame(() => requestAnimationFrame(() => setPhase("open")));
		return () => {
			cancelAnimationFrame(frame);
			clearTimeout(leaving.current);
		};
	}, [from]);

	useEffect(() => {
		if (!more) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
	}, [more]);

	// Placed after layout, before paint; again whenever the content changes (menu <-> emoji panel).
	useLayoutEffect(() => {
		const mineNow = item?.kind === "pending" || item?.message.fromId === store.selfId;
		if (from !== null && stack.current !== null) placeLifted(stack.current, from, mineNow);
		else if (pop.current !== null) place(pop.current, anchor, mineNow);
	});

	// The popover closes at once; the lifted message sinks back first, while an action runs straight away.
	const close = () => {
		const done = () => {
			ui.menu.set(null);
			document.querySelector<HTMLElement>(`.messages [data-key="${itemKey}"]`)?.focus();
		};
		if (from === null) {
			done();
			return;
		}
		if (phase === "leave") return;
		setPhase("leave");
		leaving.current = setTimeout(done, LEAVE_MS);
	};

	if (item === undefined) return null;
	const pickedText = picked.text;
	const mine = item.kind === "pending" || item.message.fromId === store.selfId;
	const failure = (err: unknown) => {
		void err;
		toasts.show(copy.common.failed);
	};
	const text = item.kind === "pending" ? item.pending.text : item.message.text;
	const copyEntry: MenuEntry = {
		label: copy.menu.copy,
		icon: "copy",
		run: () => {
			void copyText(text).then((ok) => toasts.show(ok ? copy.menu.copiedText : copy.common.failed));
		},
	};

	const entries: MenuEntry[] = [];
	// Part of the message's text selected with the mouse (as Telegram's "Copy Selected Text").
	if (pickedText !== "") {
		entries.push({
			label: copy.menu.copySelected,
			icon: "copy",
			run: () => {
				void copyText(pickedText).then((ok) => toasts.show(ok ? copy.menu.copiedText : copy.common.failed));
			},
		});
	}
	if (item.kind === "pending") {
		const pending = item.pending;
		if (pending.failure !== null) {
			entries.push({ label: copy.menu.resend, icon: "send", run: () => source.retryOutbox(pending.outboxId).catch(failure) });
		}
		entries.push(copyEntry);
		entries.push({ label: copy.menu.discard, icon: "trash", danger: true, separated: true, run: () => source.discardOutbox(pending.outboxId).catch(failure) });
	} else if (item.message.recalled) {
		// A recalled message has nothing left but its place: it can only be hidden on your side.
		const message = item.message;
		entries.push({ label: copy.menu.deleteForMe, icon: "trash", danger: true, run: () => ui.dialog.set({ kind: "delete", chatId, seq: message.seq, recall: false }) });
	} else {
		const message = item.message;
		const channel = chat?.type === "channel";
		const admin = chat?.myRole === "admin" || chat?.myRole === "owner";
		const canWrite = !channel || admin;
		// With part of the text selected, the reply answers that part.
		const quote = quoteFrom(message.text, picked);
		if (canWrite) {
			entries.push({
				label: quote === null ? copy.menu.reply : copy.menu.replySelected,
				icon: "reply",
				run: () => ui.intents.cell(chatId).set({ mode: "reply", seq: message.seq, ...(quote === null ? {} : { quote }) }),
			});
		}
		// The chat's AI panel opens about this message: who sent it, when, what it says and its seq.
		const sender =
			message.integrationLabel !== ""
				? message.integrationLabel
				: channel
					? (chat?.title ?? "")
					: message.fromId === store.selfId
						? self.name || copy.common.you
						: (author?.name ?? copy.message.unknownUser);
		entries.push({
			label: copy.menu.askAi,
			icon: "bulb",
			run: () =>
				openAiPanel(ui, chatId, {
					quote: {
						seq: message.seq,
						sender,
						date: message.date,
						text: quoteText(message),
					},
				}),
		});
		// The message's text into the composer behind a quick command, for the user to edit before it is written
		// (quick-commands.ts): nothing is written, nor sent, until they press Enter.
		const said = quoteText(message).trim();
		if (said !== "") {
			const fill = (command: string) => () => putQuickCommand(drafts, ui, chatId, backend.messageTopic(message), `/${command} ${said}`);
			entries.push({ label: copy.menu.saveToMemory, icon: "file", run: fill("nho") });
			entries.push({ label: copy.menu.writeJournal, icon: "edit", run: fill("nhatky") });
		}
		// An album goes on as a whole, as from its quick Forward button.
		const seqs = albumSeqs(store.items(chatId), message);
		entries.push({ label: copy.menu.forward, icon: "forward", run: () => ui.dialog.set({ kind: "forward", chatId, seq: message.seq, seqs }) });
		if (!isSavedChat(chat, null)) {
			entries.push({
				label: copy.menu.saveToCloud,
				icon: "cloud",
				// CreatePrivate with yourself answers your saved chat, creating it when needed.
				run: () =>
					remote
						.createPrivate(store.selfId)
						.then((saved) => remote.forward(chatId, seqs, saved))
						.then(() => toasts.show(copy.menu.savedToCloud), failure),
			});
		}
		// «Lưu vào Knowledge»: only while Knowledge shows and takes writes (kb-gate.ts); a file only of a kind it keeps.
		const keptFile = message.media !== undefined && KB_FILE.test(message.media.fileName) ? message.media : null;
		if (kbAccess.writable && (said !== "" || keptFile !== null)) {
			const dialogView = store.dialog(chatId);
			entries.push({
				label: copy.menu.saveToKb,
				icon: "file",
				run: () =>
					requestKbSave({
						chatId,
						seq: message.seq,
						chatTitle: dialogView === undefined ? (chat?.title ?? "") : dialogTitle(dialogView, copy),
						hasText: said !== "",
						file: keptFile === null ? null : { name: keptFile.fileName, size: keptFile.size },
						chatHiddenFromAi: dialogView?.dialog.hiddenFromAi === true,
					}),
			});
		}
		if (message.text !== "") entries.push(copyEntry);
		const media = message.media;
		// In an album, the picture under the pointer rather than the one carrying the menu.
		const pressed = store.items(chatId).find((other) => other.kind === "message" && other.message.seq === mediaSeq);
		const pictured = pressed?.kind === "message" ? pressed.message : message;
		const picture = pictured.media;
		if (picture !== undefined && canCopyImage(picture)) {
			entries.push({
				label: copy.menu.copyImage,
				icon: "copy",
				run: () => {
					void copyImage(source, chatId, pictured.seq, picture).then((result) =>
						toasts.show(result === "copied" ? copy.menu.copiedImage : result === "gone" ? copy.menu.mediaGone : copy.common.failed),
					);
				},
			});
		}
		if (media !== undefined) {
			entries.push({
				label: copy.menu.download,
				icon: "arrow-down",
				run: () => {
					toasts.show(copy.menu.downloading);
					void import("../media/download.ts")
						.then(({ downloadMedia }) => downloadMedia(source, chatId, message.seq, media))
						.then(
							(ok) => {
								if (!ok) toasts.show(copy.menu.mediaGone);
							},
							failure,
						);
				},
			});
		}
		// Hiding the GIFs and stickers of one person in Telegram chats: offered on one of those, and undone from any message of theirs.
		const gifsHidden = gifsHiddenFrom(store.selfId, message.fromId);
		if (!mine && chat?.externalApp === "telegram" && (gifsHidden || (media !== undefined && isGifOrSticker(media)))) {
			entries.push({
				label: gifsHidden ? copy.menu.showGifs(sender) : copy.menu.hideGifs(sender),
				icon: gifsHidden ? "eye" : "eye-off",
				run: () => setGifsHiddenFrom(store.selfId, message.fromId, !gifsHidden),
			});
		}
		if (canEdit(message, store.selfId, limits)) {
			entries.push({ label: copy.menu.edit, icon: "edit", run: () => ui.intents.cell(chatId).set({ mode: "edit", seq: message.seq }) });
		}
		if (canPin(chat)) {
			const pinned = chat?.pinnedSeq === message.seq || pins.listed(chatId, message.seq);
			const direct = pinned || chat?.type === "private" || chat?.type === "secret";
			entries.push({
				label: pinned ? copy.menu.unpin : copy.menu.pin,
				icon: "pin",
				run: () => {
					// Groups and channels ask first (notify everyone or pin quietly); a private chat pins at once.
					if (!direct) {
						ui.dialog.set({ kind: "pin", chatId, seq: message.seq });
						return;
					}
					(pinned ? remote.unpin(chatId, message.seq) : remote.pin(chatId, message.seq)).then(
						() => {
							if (pinned) pins.forget(chatId, [message.seq]);
							toasts.show(pinned ? copy.menu.unpinned : copy.menu.pinned);
						},
						failure,
					);
				},
			});
		}
		if (canSeeReaders(message, chat, store.selfId, limits)) {
			entries.push({ label: copy.menu.readBy, icon: "eye", run: () => ui.dialog.set({ kind: "readBy", chatId, seq: message.seq }) });
		}
		// Selecting several messages, this one (its whole album) first.
		entries.push({ label: copy.menu.select, icon: "check", run: () => startSelection(ui, chatId, seqs) });
		if (!mine && backend.features.has("report")) {
			entries.push({
				label: copy.menu.report,
				icon: "flag",
				run: () =>
					ui.dialog.set({
						kind: "report",
						target: { kind: "message", chatId, seq: message.seq },
						name: author?.name ?? copy.message.unknownUser,
						blockUserId: message.fromId,
					}),
			});
		}
		if (mine) {
			entries.push({
				label: copy.menu.recall,
				icon: { glyph: "refresh" },
				danger: true,
				separated: true,
				run: () => ui.dialog.set({ kind: "delete", chatId, seq: message.seq, recall: true }),
			});
		}
		entries.push({
			label: copy.menu.deleteForMe,
			icon: "trash",
			danger: true,
			separated: !mine,
			run: () => ui.dialog.set({ kind: "delete", chatId, seq: message.seq, recall: false }),
		});
	}

	const react = (emoji: string) => {
		if (item.kind !== "message") return;
		const current = item.message.reactions.find((r) => r.chosen)?.emoji;
		remote
			.setReaction(chatId, item.message.seq, current === emoji ? "" : emoji)
			.catch((err: unknown) => toasts.show(isReactionRefused(err) ? copy.common.reactionRefused : copy.common.failed));
		close();
	};

	const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
		const index = items.indexOf(document.activeElement as HTMLElement);
		const next = items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length];
		next?.focus();
	};

	const reactions =
		item.kind === "message" && !item.message.recalled && !more ? (
			<div className="react-picker" role="group" aria-label={copy.menu.react}>
				{quickReactions(chat?.externalApp, Object.keys(copy.menu.reactionNames)).map((emoji) => (
					<button key={emoji} type="button" aria-label={copy.menu.reactionNames[emoji] ?? emoji} onClick={() => react(emoji)}>
						{emoji}
					</button>
				))}
				<button type="button" className="more-react" aria-label={copy.menu.moreReactions} aria-expanded={false} onClick={() => setMore(true)}>
					<Icon name="plus" />
				</button>
			</div>
		) : null;
	const actions = more ? (
		<EmojiPicker mode="reaction" onPick={react} taken={(emoji) => reactionTaken(chat?.externalApp, emoji)} onClose={close} />
	) : (
		// eslint-disable-next-line jsx-a11y/interactive-supports-focus -- focus sits on the menu items; the menu only receives their arrow keys
		<div className="menu" role="menu" ref={menu} aria-label={mine ? copy.menu.labelMine : copy.menu.label} onKeyDown={onMenuKey}>
			{entries.map((entry) => (
				<MenuButton key={entry.label} entry={entry} onDone={close} />
			))}
		</div>
	);
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			close();
		}
	};

	if (from !== null) {
		let bubble: ReactNode;
		if (item.kind === "pending") {
			bubble = <PendingBubble chatId={chatId} itemKey={itemKey} pending={item.pending} chat={chat} tabbable={false} inert />;
		} else {
			bubble = <MessageBubble chatId={chatId} itemKey={itemKey} message={item.message} chat={chat} readOutboxMaxSeq={readOutboxMaxSeq} tabbable={false} inert />;
		}
		return (
			<div
				className="ctx-layer"
				data-phase={phase}
				role="presentation"
				onClick={(event) => {
					if (event.target === event.currentTarget) close();
				}}
				onKeyDown={onKeyDown}
			>
				<div ref={stack} className={mine ? "ctx-stack mine" : "ctx-stack"}>
					{reactions}
					<div className="ctx-message" aria-hidden="true" inert style={{ width: from.width }}>
						{bubble}
					</div>
					{actions}
				</div>
			</div>
		);
	}

	return (
		<div ref={pop} className="ctx-pop" role="presentation" onKeyDown={onKeyDown}>
			{reactions}
			{actions}
		</div>
	);
}

function MenuButton({ entry, onDone }: { entry: MenuEntry; onDone: () => void }) {
	return (
		<>
			{entry.separated === true && <hr />}
			<button
				type="button"
				role="menuitem"
				className={entry.danger === true ? "danger" : undefined}
				onClick={() => {
					onDone();
					entry.run();
				}}
			>
				{typeof entry.icon === "string" ? <Icon name={entry.icon} /> : <Glyph name={entry.icon.glyph} />}
				{entry.label}
			</button>
		</>
	);
}
