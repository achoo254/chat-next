// The card of a person mentioned in a message (mention-entity.tsx), loaded on
// the first tap. The same for every chat, synced with Zalo, Telegram or not:
// the person's name and picture, "Nhắn tin riêng" and "Xem trang cá nhân".
// "Nhắn tin riêng" only opens a private chat you already have with them (a
// synced Zalo or Telegram conversation is one); it never starts a new one, so
// without such a chat it is dimmed and says why. It floats like the e-mail
// menu (email-menu.tsx): a portal kept inside the window, closed by a scroll,
// with the keyboard of every PopupMenu. A person of the user's Telegram or
// Zalo accounts also gets «Thêm vào danh bạ» (contact-profile-entry.tsx).
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/screen-icons.tsx";
import { matchRoute, navigate, paths, usePathname } from "../../router.tsx";
import { useCopy } from "../copy/use-copy.ts";
import type { ChatStore } from "../data/store.ts";
import { useServices, useUser } from "../data/services.tsx";
import { ChatAvatar } from "./parts.tsx";
import { PopupMenu } from "./popup-menu.tsx";
import { useUi } from "./ui-context.tsx";
import "./mention-menu.css";

/** «Thêm vào danh bạ», loaded only for a person seen in a synced chat. */
const AddProfileItem = lazy(() => import("./contact-profile-entry.tsx").then((m) => ({ default: m.AddProfileItem })));

/** Gap kept between the card and the edges of the window. */
const EDGE_PX = 8;

/**
 * Who the mention names: a user id (a name mention), or a username still to look up: in
 * Chat, or (`bridgeChatId`) in the app the synced chat of that id comes from (Telegram).
 */
export type MentionTarget = { readonly userId: number } | { readonly username: string; readonly bridgeChatId?: number };

export interface MentionMenuProps {
	readonly target: MentionTarget;
	/** The text of the mention ("@Lan Anh"), shown until the user is known. */
	readonly shown: string;
	/** Where the card opens, in viewport pixels. */
	readonly x: number;
	readonly y: number;
	/** The element the card is portaled into: the open <dialog>, or the body. */
	readonly host: HTMLElement;
	/** `done`: a choice or Esc, after which focus goes back to the mention; otherwise an outside press or a scroll. */
	readonly onClose: (done: boolean) => void;
}

/** The private chat you have with this user, from your chat list; 0 for none. */
export function privateChatWith(store: Pick<ChatStore, "listSnapshot" | "dialog">, userId: number): number {
	for (const chatId of store.listSnapshot()) {
		const chat = store.dialog(chatId)?.chat;
		if (chat?.type === "private" && chat.peerUserId === userId && !chat.left) return chatId;
	}
	return 0;
}

export default function MentionMenu({ target, shown, x, y, host, onClose }: MentionMenuProps) {
	"use no memo";
	const copy = useCopy();
	const { remote, store, toasts, self, transport } = useServices();
	const ui = useUi();
	const floating = useRef<HTMLDivElement>(null);
	const closeRef = useRef(onClose);
	useEffect(() => {
		closeRef.current = onClose;
	}, [onClose]);

	// A username is looked up first; a name mention already carries its user.
	const [resolved, setResolved] = useState<number>("userId" in target ? target.userId : 0);
	const username = "username" in target ? target.username : "";
	const bridgeChatId = "username" in target ? (target.bridgeChatId ?? 0) : 0;
	useEffect(() => {
		if (username === "") return;
		let live = true;
		const lookup =
			bridgeChatId === 0
				? remote.userIdByUsername(username)
				: import("../settings/bridge-client.ts").then((m) => m.bridgeClient(transport).resolveMention(bridgeChatId, username));
		lookup.then(
			(userId) => {
				if (!live) return;
				if (userId === null) {
					toasts.show(copy.message.mentionNotFound(username));
					closeRef.current(true);
				} else setResolved(userId);
			},
			() => {
				if (!live) return;
				toasts.show(copy.common.failed);
				closeRef.current(true);
			},
		);
		return () => {
			live = false;
		};
	}, [username, bridgeChatId, remote, transport, toasts, copy]);

	const user = useUser(resolved);
	const name = user?.name ?? shown.replace(/^@/, "");
	const chatId = resolved === 0 ? 0 : privateChatWith(store, resolved);
	// The synced chat with them, or the synced chat open now (where they were mentioned).
	const route = matchRoute(usePathname());
	const openChatId = route?.name === "chat" ? route.chatId : 0;
	const syncedApps = [store.dialog(chatId)?.chat?.externalApp, store.dialog(openChatId)?.chat?.externalApp];
	const maybeBridgePerson = resolved !== 0 && resolved !== self.id && user?.isBot !== true && syncedApps.some((app) => app !== undefined);

	// Keep the card inside the window (measured after layout, before paint).
	useLayoutEffect(() => {
		const element = floating.current;
		if (element === null) return;
		const rect = element.getBoundingClientRect();
		element.style.left = `${Math.max(EDGE_PX, Math.min(x, window.innerWidth - rect.width - EDGE_PX))}px`;
		element.style.top = `${Math.max(EDGE_PX, Math.min(y, window.innerHeight - rect.height - EDGE_PX))}px`;
	}, [x, y, resolved]);

	// The card sits at the mention on screen; scrolling would leave it behind.
	useEffect(() => {
		const onScroll = () => closeRef.current(false);
		window.addEventListener("scroll", onScroll, true);
		return () => window.removeEventListener("scroll", onScroll, true);
	}, []);

	const stop = (event: SyntheticEvent) => event.stopPropagation();
	const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose(true);
		}
	};
	const openChat = () => {
		if (chatId === 0) return;
		onClose(false);
		navigate(paths.chat(chatId));
	};
	const openProfile = () => {
		if (resolved === 0) return;
		onClose(false);
		ui.dialog.set({ kind: "profile", userId: resolved });
	};

	return createPortal(
		// React events bubble out of a portal to the message, whose long press and right click open its own
		// menu: the card's gestures stop here. Esc closes it with focus back on the mention.
		<div
			className="entity-menu person-card"
			ref={floating}
			style={{ left: x, top: y }}
			onKeyDownCapture={onKeyDownCapture}
			onContextMenu={stop}
			onTouchStart={stop}
		>
			<PopupMenu label={copy.message.personMenu(name)} onClose={() => onClose(false)}>
				<div className="person-head">
					<ChatAvatar id={resolved} name={name} bot={user?.isBot === true} photoOf={resolved} photoId={user?.photoId} />
					<strong>{name}</strong>
				</div>
				{/* aria-disabled, not disabled: a dimmed item keeps focus and reads why it does nothing. */}
				<button
					type="button"
					role="menuitem"
					aria-disabled={chatId === 0}
					aria-describedby={chatId === 0 ? "person-card-no-chat" : undefined}
					onClick={openChat}
				>
					<Icon name="message" />
					<span className="grow">
						{copy.message.messagePrivately}
						{chatId === 0 && <small id="person-card-no-chat">{copy.message.noPrivateChat}</small>}
					</span>
				</button>
				<button type="button" role="menuitem" aria-disabled={resolved === 0} onClick={openProfile}>
					<Icon name="user" />
					{copy.message.viewProfile}
				</button>
				{maybeBridgePerson && (
					<Suspense fallback={null}>
						<AddProfileItem userId={resolved} name={name} apps={syncedApps} onDone={() => onClose(false)} />
					</Suspense>
				)}
			</PopupMenu>
		</div>,
		host,
	);
}
