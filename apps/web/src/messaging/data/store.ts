// UI state of the messaging screens, kept outside React (phase 6): the dialog
// list, the open chat's message window, users and the connection state.
// Components subscribe to narrow keys with useSyncExternalStore, so a new
// message re-renders its own item and its dialog row, not the whole screen.
import {
	DEFAULT_ADVISOR_PROFILE,
	DEFAULT_NOTIFICATION_SETTINGS,
	EventKeys,
	isMuted,
	MUTE_FOREVER,
	unreadTotals,
	type Chat,
	type ChatTyping,
	type ConnectionState,
	type DialogView,
	type InboxLevel,
	type FailureKind,
	type HistoryRequest,
	type MediaLimits,
	type NotificationSettings,
	type AdvisorProfile,
	type PendingMessage,
	type ReplyQuote,
	type ScreenSnapshot,
	type StoredMessage,
	type User,
} from "@achoo254/chat-core";
import { browserNetwork, ConnectionStatus, type NetworkStatus } from "./connection-status.ts";
import { Permission } from "./remote.ts";
import { chatKind, FOLDERS, inFolder, isSavedChat, withKnownApps, type ChatKind, type Folder } from "./format.ts";
import type { ChatSource } from "./source.ts";

export type WindowItem =
	| { readonly kind: "message"; readonly message: StoredMessage }
	| { readonly kind: "pending"; readonly pending: PendingMessage };

export interface ChatWindow {
	readonly chatId: number;
	/** Render keys, oldest first. */
	readonly keys: readonly string[];
	readonly status: "loading" | "ready";
	readonly failure: FailureKind | null;
	readonly hasOlder: boolean;
	readonly hasNewer: boolean;
	/** The window ends at the newest message, so new ones append. */
	readonly live: boolean;
	readonly loadingOlder: boolean;
	/** First unread incoming seq when the chat was opened; 0 when none. */
	readonly unreadFromSeq: number;
	/** Message to scroll to (jump from search or the pinned bar); 0 when none. */
	readonly focusSeq: number;
	/** The part of that message to highlight (a jump from a reply that quotes it); null for the whole message. */
	readonly focusQuote: ReplyQuote | null;
	/** Bumps on every jump so the list scrolls even to the same seq. */
	readonly focusToken: number;
	/** Bumps on every opening of the chat, so the list goes to the unread divider again. */
	readonly openings: number;
	/** Bumps when the list is asked to go to the newest message (the open chat's row clicked again). */
	readonly newestToken: number;
	/** Messages of this chat still in the outbox (the offline banner counts them). */
	readonly pendingCount: number;
}

export type ListStatus = "loading" | "ready";

/** What the chat list needs of a dialog to filter, count and size its row. */
export interface ListEntry {
	readonly chatId: number;
	readonly kind: ChatKind;
	/** The user's chat with themselves ("Cloud của tôi"). */
	readonly saved: boolean;
	readonly forum: boolean;
	/** Unread messages or mentions, or marked as unread ("Đánh dấu chưa đọc", synced). */
	readonly unread: boolean;
	readonly muted: boolean;
	readonly pinned: boolean;
	/** The app the chat is synced with, whatever the direction (Chat Bridge); "" for other chats. */
	readonly app: string;
	/**
	 * How much the chat needs an answer (Dialog.inboxLevel), while something in it is unread: reading it
	 * here drops the label at once, before the server's update comes.
	 */
	readonly inbox: InboxLevel;
}

export interface UnreadTotals {
	readonly messages: number;
	readonly chats: number;
}

/** Earlier builds kept "marked as unread" in this browser only; the mark is synced now. */
function dropLegacyUnreadMarks(selfId: number): void {
	try {
		window.localStorage.removeItem(`chat:unread-marks:${selfId}`);
	} catch {
		// Storage off: nothing was kept.
	}
}

const NO_TYPING: readonly ChatTyping[] = [];
const MAX_WINDOW = 120;
const PAGE = 40;
const FIRST_PAGE = 60;
const DIALOG_LIMIT = 1000;
const KEPT_WINDOWS = 6;

/** Where the reader left a list scrolled up: the first message on screen, and its top's distance above the list's top. */
export interface KeptPosition {
	readonly seq: number;
	readonly offset: number;
}

const positionKey = (chatId: number, topicId: number) => `${chatId}:${topicId}`;
/** Most users one GetUsers may ask for (server/internal/chat/users.go getUsersMax). */
const GET_USERS_MAX = 200;

type Listener = () => void;

/** Render key that survives the pending → confirmed transition (same random_id). */
export function messageKey(message: StoredMessage): string {
	return message.randomId !== 0 ? `r${message.randomId}` : `s${message.seq}`;
}

export function pendingKey(pending: PendingMessage): string {
	return `r${pending.randomId}`;
}

function messageSignature(message: StoredMessage): string {
	const reactions = message.reactions.map((r) => `${r.emoji}:${r.count}:${r.chosen ? 1 : 0}:${r.recentUserIds.join("/")}`).join(",");
	// The server fills in media (poster, waveform) and link preview photos with edits that keep edit_version.
	const media = message.media === undefined ? "" : `${message.media.fileId}:${message.media.sizes.length}:${message.media.waveform.length}:${message.media.inlineThumb.length}`;
	const preview = message.linkPreview === null ? "" : `${message.linkPreview.title}:${message.linkPreview.photo?.fileId ?? ""}`;
	const keyboard = message.keyboard?.kind === "keyboard" && message.keyboard.hidden ? 1 : 0;
	// A vote or the closing of a poll keeps edit_version too.
	const poll = message.poll === undefined ? "" : JSON.stringify([message.poll.counts, message.poll.chosen, message.poll.closed, message.poll.correct, message.poll.recentVoters]);
	return `${message.seq}|${message.editVersion}|${message.stale ? 1 : 0}|${message.recalled ? 1 : 0}|${keyboard}|${reactions}|${media}|${preview}|${poll}|${message.text}`;
}

function itemSignature(item: WindowItem): string {
	return item.kind === "message"
		? `m${messageSignature(item.message)}`
		: `p${item.pending.outboxId}|${item.pending.failure ?? ""}|${item.pending.albumId ?? 0}|${item.pending.text}`;
}

function sameKeys<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((key, index) => key === b[index]);
}

/** Where the unread divider of a chat goes: after its read position while something is unread; 0 for none. */
function unreadFrom(view: DialogView): number {
	return view.dialog.unreadCount > 0 ? view.dialog.readInboxMaxSeq + 1 : 0;
}

/** The least time between two reloads of a chat's window while events keep arriving. */
const REFRESH_MIN_GAP_MS = 750;

/**
 * Runs `task` at most once at a time; calls made meanwhile collapse into one
 * rerun. A rerun starts at least `minGapMs` after the previous run began, so a
 * steady stream of events (an import filling a chat) cannot keep the task, and
 * the screen it redraws, running back to back. The first run after a quiet
 * spell starts at once.
 */
export class Coalescer {
	private running = false;
	private again = false;
	private waiting = false;
	private startedAt = -Infinity;

	constructor(
		private readonly task: () => Promise<void>,
		private readonly minGapMs = 0,
	) {}

	run(): void {
		if (this.running || this.waiting) {
			this.again = true;
			return;
		}
		// Too soon after the last run began (even if it has finished): the run waits for the gap.
		const wait = this.startedAt + this.minGapMs - Date.now();
		if (wait > 0) {
			this.waiting = true;
			setTimeout(() => {
				this.waiting = false;
				this.again = false;
				this.run();
			}, wait);
			return;
		}
		this.running = true;
		this.startedAt = Date.now();
		void this.task()
			.catch(() => undefined)
			.finally(() => {
				this.running = false;
				if (this.again) {
					this.again = false;
					this.run();
				}
			});
	}
}

interface WindowState {
	window: ChatWindow;
	items: Map<string, WindowItem>;
	signatures: Map<string, string>;
	generation: number;
	/** The load of a jump still under way; a refresh waits for it instead of superseding it. */
	jump: Promise<void> | null;
	refresh: Coalescer;
}

export interface StoreOptions {
	readonly selfId: number;
	readonly onError?: (error: unknown, context: string) => void;
	/** What the device reports about its network; the browser's by default. */
	readonly network?: NetworkStatus;
	/**
	 * Asks the server for users the source does not know. The source answers
	 * from the database of the tab that leads, which may run an older build
	 * that never fetches a missing user (a chat partner stored without the
	 * user); this tab then fills them in itself.
	 */
	readonly fetchUsers?: (ids: readonly number[]) => Promise<User[]>;
	/** The name a deleted account shows under ("Tài khoản đã xoá"); the server sends none. */
	readonly deletedName?: string;
}

export class ChatStore {
	private readonly listeners = new Map<string, Set<Listener>>();
	private readonly dialogs = new Map<number, DialogView>();
	private readonly dialogJson = new Map<number, string>();
	private order: readonly number[] = [];
	private entries: readonly ListEntry[] = [];
	private readonly entryById = new Map<number, ListEntry>();
	private folderUnread: Readonly<Record<Folder, number>> = { all: 0, private: 0, group: 0, bot: 0 };
	private appUnread: ReadonlyMap<string, number> = withKnownApps(new Map());
	private settings: NotificationSettings = DEFAULT_NOTIFICATION_SETTINGS;
	private totals: UnreadTotals = { messages: 0, chats: 0 };
	private readonly settingsRefresh = new Coalescer(() => this.loadSettings());
	private advisor: AdvisorProfile = DEFAULT_ADVISOR_PROFILE;
	/** The profile came from the server (or the device's copy of it): until then `advisor` holds only defaults. */
	private advisorLoaded = false;
	private readonly advisorRefresh = new Coalescer(() => this.loadAdvisor());
	private muteTimer: ReturnType<typeof setTimeout> | undefined;
	private listStatus: ListStatus = "loading";
	private readonly users = new Map<number, User>();
	private readonly chats = new Map<number, Chat | null>();
	private readonly windows = new Map<number, WindowState>();
	private readonly positions = new Map<string, KeptPosition>();
	private readonly lookups = new Map<string, StoredMessage | null>();
	private readonly lookupsInFlight = new Set<string>();
	private readonly connection: ConnectionStatus;
	/** Who is typing, per chat (ChatSource.typing). */
	private typingByChat = new Map<number, ChatTyping[]>();
	/** AppConfig media limits; null until read once. */
	private limits: MediaLimits | null = null;
	private readonly limitsRefresh = new Coalescer(() => this.loadLimits());
	private readonly wantedUsers = new Set<number>();
	private usersScheduled = false;
	private readonly dialogRefresh = new Coalescer(() => this.loadDialogs());
	private readyWaiters: (() => void)[] = [];
	/**
	 * Open windows whose unread divider follows the dialog's read position:
	 * during a sync the server's read state can land after the messages.
	 * Moves caused by this client's own reading (ownReads) leave it where
	 * the reader found it.
	 */
	private readonly unreadTracking = new Set<number>();
	/** Newest seq this client marked read in each chat since it was opened. */
	private readonly ownReads = new Map<number, number>();
	/**
	 * Chats read live: open in a visible tab with their newest message on
	 * screen. New messages there are read as they arrive and never show as
	 * unread in between; the value is the newest seq already marked read.
	 */
	private readonly liveRead = new Map<number, number>();
	/** Which windows (by name) show each chat's newest message right now; the chat is live while any does. */
	private readonly liveViewers = new Map<number, Set<string>>();
	/** What the source reported for each dialog, before live reading hid its unread messages. */
	private readonly sourceViews = new Map<number, DialogView>();
	private readonly unsubscribe: () => void;
	private disposed = false;

	readonly selfId: number;

	constructor(
		readonly source: ChatSource,
		private readonly options: StoreOptions,
		snapshot: ScreenSnapshot | null = null,
	) {
		this.selfId = options.selfId;
		this.connection = new ConnectionStatus(options.network ?? browserNetwork, () => this.emit("connection"));
		dropLegacyUnreadMarks(options.selfId);
		if (snapshot !== null && snapshot.userId === options.selfId && snapshot.dialogs.length > 0) {
			this.applyDialogs(snapshot.dialogs.map((d) => ({ ...d, topMessage: d.topMessage === null ? null : { ...d.topMessage, stale: true } })));
			for (const user of snapshot.users) this.users.set(user.id, this.shown(user));
		}
		this.unsubscribe = source.events.subscribeBatches((keys) => this.onKeys(keys));
		this.dialogRefresh.run();
		this.settingsRefresh.run();
		this.advisorRefresh.run();
		this.limitsRefresh.run();
		this.refreshConnection();
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.muteTimer);
		this.connection.dispose();
		this.unsubscribe();
		this.listeners.clear();
	}

	// ------------------------------------------------------------- subscriptions

	subscribe(key: string, listener: Listener): () => void {
		let set = this.listeners.get(key);
		if (set === undefined) {
			set = new Set();
			this.listeners.set(key, set);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(key);
			current?.delete(listener);
			if (current?.size === 0) this.listeners.delete(key);
		};
	}

	private emit(key: string): void {
		const set = this.listeners.get(key);
		if (set === undefined) return;
		for (const listener of [...set]) listener();
	}

	/** Reports a failure of a background load (also used by caches built on the store). */
	reportError(error: unknown, context: string): void {
		if (!this.disposed) this.options.onError?.(error, context);
	}

	private onKeys(keys: readonly string[]): void {
		if (this.disposed) return;
		let dialogs = false;
		const histories = new Set<number>();
		for (const key of keys) {
			if (key === "dialogs" || key.startsWith("dialog:")) dialogs = true;
			else if (key.startsWith("chat:")) {
				dialogs = true;
				const id = Number(key.slice(5));
				if (this.chats.has(id)) void this.loadChat(id);
			} else if (key.startsWith("user:")) {
				dialogs = true;
				const id = Number(key.slice(5));
				if (this.users.has(id)) this.wantUser(id, true);
			} else if (key.startsWith("history:")) histories.add(Number(key.slice(8)));
			else if (key.startsWith("message:")) histories.add(Number(key.split(":")[1]));
			else if (key === "outbox") for (const id of this.windows.keys()) histories.add(id);
			else if (key === "connection") this.refreshConnection();
			else if (key === EventKeys.typing) this.loadTyping();
			else if (key === EventKeys.notificationSettings) this.settingsRefresh.run();
			else if (key === EventKeys.advisorProfile) this.advisorRefresh.run();
		}
		if (dialogs) this.dialogRefresh.run();
		for (const chatId of histories) {
			this.windows.get(chatId)?.refresh.run();
			this.dropLookups(chatId);
		}
	}

	// ------------------------------------------------------------- dialogs

	listSnapshot(): readonly number[] {
		return this.order;
	}

	listState(): ListStatus {
		return this.listStatus;
	}

	dialog(chatId: number): DialogView | undefined {
		return this.dialogs.get(chatId);
	}

	/** The user may create invite links in at least one group or channel of the list (server rule canInvite). */
	canInviteSomewhere(): boolean {
		for (const { chat } of this.dialogs.values()) {
			if (chat === null || chat.left || (chat.type !== "group" && chat.type !== "channel")) continue;
			if (chat.myRole === "owner" || chat.myRole === "admin") return true;
			if (chat.type === "group" && (chat.myPermissions & Permission.addMembers) !== 0) return true;
		}
		return false;
	}

	refreshDialogs(): void {
		this.dialogRefresh.run();
	}

	private async loadDialogs(): Promise<void> {
		try {
			const views = await this.source.dialogs(DIALOG_LIMIT);
			if (this.disposed) return;
			this.applyDialogs(views);
		} catch (err) {
			this.reportError(err, "load dialogs");
		} finally {
			if (!this.disposed && this.listStatus === "loading") this.markListReady();
		}
	}

	private markListReady(): void {
		this.listStatus = "ready";
		this.emit("list");
		const waiters = this.readyWaiters;
		this.readyWaiters = [];
		for (const resolve of waiters) resolve();
	}

	private lateUnread(chatId: number, view: DialogView): void {
		const state = this.windows.get(chatId);
		if (state === undefined) return;
		const own = this.ownReads.get(chatId) ?? 0;
		if (own !== 0 && view.dialog.readInboxMaxSeq >= own) return;
		this.setWindow(state, { ...state.window, unreadFromSeq: unreadFrom(view) });
	}

	/**
	 * The open chat shows its newest message in a visible tab (`live`), or no
	 * longer does. While it does, what arrives is read at once: the chat's
	 * row, the folder badges and the app badge never count it.
	 */
	setLiveRead(chatId: number, live: boolean, viewer = ""): void {
		// The page and the compact window can show the same chat: it is read live while any of them does.
		const viewers = this.liveViewers.get(chatId) ?? new Set<string>();
		if (live) viewers.add(viewer);
		else viewers.delete(viewer);
		if (viewers.size === 0) this.liveViewers.delete(chatId);
		else this.liveViewers.set(chatId, viewers);
		const anyLive = viewers.size > 0;
		if (anyLive === this.liveRead.has(chatId)) return;
		if (anyLive) {
			this.liveRead.set(chatId, 0);
		} else {
			this.liveRead.delete(chatId);
		}
		this.reapplyDialog(chatId);
	}

	/**
	 * Applies the source's dialog of one chat again (its live reading started
	 * or ended): only that chat's view depends on it, so the other dialogs of
	 * the list are not compared again on every chat switch.
	 */
	private reapplyDialog(chatId: number): void {
		const view = this.sourceViews.get(chatId);
		if (view !== undefined && this.applyView(view)) this.refreshEntries();
	}

	/** The dialog as a live-read chat shows it: everything read; the read is sent once per newest seq. */
	private readLive(view: DialogView): DialogView {
		const { dialog } = view;
		const marked = this.liveRead.get(dialog.chatId);
		// Mentions are left as the server counts them: one stays unread until its message is
		// shown, not when the chat is read past it.
		if (marked === undefined || dialog.unreadCount === 0) return view;
		if (dialog.topSeq > marked && dialog.topSeq > dialog.readInboxMaxSeq) {
			this.liveRead.set(dialog.chatId, dialog.topSeq);
			this.noteRead(dialog.chatId, dialog.topSeq);
			this.source.markRead(dialog.chatId, dialog.topSeq).catch((err: unknown) => {
				if (this.liveRead.get(dialog.chatId) === dialog.topSeq) this.liveRead.set(dialog.chatId, 0);
				this.reportError(err, "mark read");
			});
		}
		return {
			...view,
			dialog: { ...dialog, readInboxMaxSeq: Math.max(dialog.readInboxMaxSeq, dialog.topSeq), unreadCount: 0 },
		};
	}

	/** This client marks the chat read up to `seq`: the unread divider does not move for it. */
	noteRead(chatId: number, seq: number): void {
		this.ownReads.set(chatId, Math.max(this.ownReads.get(chatId) ?? 0, seq));
	}

	/** Resolves once the dialog list (local database or snapshot) has been read. */
	private whenListReady(): Promise<void> {
		if (this.listStatus === "ready") return Promise.resolve();
		return new Promise((resolve) => this.readyWaiters.push(resolve));
	}

	/** Takes the source's view of one dialog; true when the dialog as shown changed. */
	private applyView(sourceView: DialogView): boolean {
		const id = sourceView.dialog.chatId;
		this.sourceViews.set(id, sourceView);
		if (this.unreadTracking.has(id)) this.lateUnread(id, sourceView);
		const view = this.readLive(sourceView);
		const json = JSON.stringify(view);
		if (this.dialogJson.get(id) === json) return false;
		this.dialogJson.set(id, json);
		this.dialogs.set(id, this.withKnownPeer(view));
		if (view.chat !== null) this.chats.set(id, view.chat);
		if (view.peer !== null) this.users.set(view.peer.id, this.shown(view.peer));
		// A private chat stored without its peer: fetch it so the row is not shown as deleted.
		else if (view.chat?.type === "private" && view.chat.peerUserId !== 0) this.wantUser(view.chat.peerUserId);
		const from = view.topMessage?.fromId ?? 0;
		if (from !== 0 && from !== this.selfId) this.wantUser(from);
		this.emit(`dialog:${id}`);
		return true;
	}

	private applyDialogs(views: readonly DialogView[]): void {
		const seen = new Set<number>();
		for (const sourceView of views) {
			seen.add(sourceView.dialog.chatId);
			this.applyView(sourceView);
		}
		for (const id of [...this.dialogs.keys()]) {
			if (!seen.has(id)) {
				this.dialogs.delete(id);
				this.dialogJson.delete(id);
				this.sourceViews.delete(id);
				this.emit(`dialog:${id}`);
			}
		}
		const order = views.map((view) => view.dialog.chatId);
		if (!sameKeys(order, this.order)) {
			this.order = order;
			this.emit("list");
		}
		this.refreshEntries();
		if (views.length > 0 && this.listStatus === "loading") this.markListReady();
	}

	/** The list as the chat list filters it, in list order (pinned chats first). */
	listEntries(): readonly ListEntry[] {
		return this.entries;
	}

	/** Chats with unread messages per built-in folder (the folder badges); muted chats count only when the user chose so. */
	folderCounts(): Readonly<Record<Folder, number>> {
		return this.folderUnread;
	}

	/** The apps chats are synced with (Telegram and Zalo always), each with its chats with unread messages (the platform folders). */
	appFolders(): ReadonlyMap<string, number> {
		return this.appUnread;
	}

	/** The list entry of one chat (muted, pinned, unread), for its row and menus. */
	listEntry(chatId: number): ListEntry | undefined {
		return this.entryById.get(chatId);
	}

	// ------------------------------------------------------------- notification settings and badge

	/** The user's notification settings (the defaults until they load). */
	notificationSettings(): NotificationSettings {
		return this.settings;
	}

	/** Changes notification settings on the server; the store follows the saved result. */
	async setNotificationSettings(change: Partial<NotificationSettings>): Promise<NotificationSettings> {
		const saved = await this.source.setNotificationSettings(change);
		if (!this.disposed) this.applySettings(saved);
		return saved;
	}

	/**
	 * Unread messages and chats of the app badge (tab title, installed app
	 * icon), from the same dialogs as the list and folder badges; muted chats
	 * count when the settings say so.
	 */
	unreadTotals(): UnreadTotals {
		return this.totals;
	}

	/** Reads the settings again (the settings screen waits for them); rejects when they cannot be read. */
	async loadNotificationSettings(): Promise<NotificationSettings> {
		const settings = await this.source.notificationSettings();
		if (!this.disposed) this.applySettings(settings);
		return settings;
	}

	private async loadSettings(): Promise<void> {
		try {
			await this.loadNotificationSettings();
		} catch (err) {
			this.reportError(err, "notification settings");
		}
	}

	private applySettings(settings: NotificationSettings): void {
		const same = (Object.keys(settings) as (keyof NotificationSettings)[]).every((key) => settings[key] === this.settings[key]);
		if (same) return;
		const badgeChanged = settings.badgeMuted !== this.settings.badgeMuted;
		this.settings = settings;
		this.emit("settings");
		if (badgeChanged) this.refreshEntries();
	}

	// ------------------------------------------------------------- Advisor profile

	/** The Advisor profile is the user's own, not the defaults before it arrived (a machine is never changed by the defaults). */
	advisorProfileLoaded(): boolean {
		return this.advisorLoaded;
	}

	/** The user's Advisor profile (the defaults until it loads). */
	advisorProfile(): AdvisorProfile {
		return this.advisor;
	}

	/** Changes the Advisor profile on the server; the store follows the saved result. */
	async setAdvisorProfile(change: Partial<AdvisorProfile>): Promise<AdvisorProfile> {
		const saved = await this.source.setAdvisorProfile(change);
		if (!this.disposed) this.applyAdvisor(saved);
		return saved;
	}

	private async loadAdvisor(): Promise<void> {
		try {
			const profile = await this.source.advisorProfile();
			if (!this.disposed) this.applyAdvisor(profile);
		} catch (err) {
			this.reportError(err, "advisor profile");
		}
	}

	private applyAdvisor(profile: AdvisorProfile): void {
		const a = this.advisor;
		if (!this.advisorLoaded) {
			this.advisorLoaded = true;
			this.advisor = profile;
			this.emit("advisor");
			return;
		}
		if (
			profile.name === a.name &&
			profile.lookId === a.lookId &&
			profile.tone === a.tone &&
			profile.autoSession === a.autoSession &&
			profile.keyRemovedAt === a.keyRemovedAt &&
			profile.inboxTriage === a.inboxTriage
		)
			return;
		this.advisor = profile;
		this.emit("advisor");
	}

	/** Rebuilds the list entries and folder counts; listeners hear only of real changes. */
	private refreshEntries(): void {
		const now = Math.floor(Date.now() / 1000);
		let nextMuteEnd = 0;
		const entries: ListEntry[] = [];
		const counts: Record<Folder, number> = { all: 0, private: 0, group: 0, bot: 0 };
		const appCounts = new Map<string, number>();
		const changed: number[] = [];
		const seen = new Set<number>();
		for (const chatId of this.order) {
			const view = this.dialogs.get(chatId);
			if (view === undefined) continue;
			const { dialog } = view;
			const muted = isMuted(dialog, now);
			if (muted && dialog.muteUntil !== MUTE_FOREVER && (nextMuteEnd === 0 || dialog.muteUntil < nextMuteEnd)) nextMuteEnd = dialog.muteUntil;
			const forum = view.chat?.forum === true;
			const unread = dialog.unreadCount > 0 || dialog.unreadMentionsCount > 0 || dialog.unreadMark;
			const fresh: ListEntry = {
				chatId,
				kind: chatKind(view.chat, view.peer, forum),
				saved: isSavedChat(view.chat, view.peer),
				forum,
				unread,
				muted,
				pinned: dialog.pinned,
				app: view.chat?.externalApp ?? "",
				inbox: unread ? dialog.inboxLevel : "none",
			};
			const previous = this.entryById.get(chatId);
			const same =
				previous !== undefined &&
				previous.kind === fresh.kind &&
				previous.saved === fresh.saved &&
				previous.forum === fresh.forum &&
				previous.unread === fresh.unread &&
				previous.muted === fresh.muted &&
				previous.pinned === fresh.pinned &&
				previous.app === fresh.app &&
				previous.inbox === fresh.inbox;
			const entry = same ? previous : fresh;
			if (!same) {
				this.entryById.set(chatId, entry);
				changed.push(chatId);
			}
			seen.add(chatId);
			entries.push(entry);
			if (entry.app !== "" && !appCounts.has(entry.app)) appCounts.set(entry.app, 0);
			if (!entry.unread || (muted && !this.settings.badgeMuted)) continue;
			for (const folder of FOLDERS) if (inFolder(entry.kind, folder)) counts[folder]++;
			if (entry.app !== "") appCounts.set(entry.app, (appCounts.get(entry.app) ?? 0) + 1);
		}
		for (const chatId of [...this.entryById.keys()]) {
			if (seen.has(chatId)) continue;
			this.entryById.delete(chatId);
			changed.push(chatId);
		}
		if (changed.length > 0 || !sameKeys(entries, this.entries)) {
			this.entries = entries;
			this.emit("entries");
			for (const chatId of changed) this.emit(`entry:${chatId}`);
		}
		const apps = withKnownApps(new Map([...appCounts].sort(([a], [b]) => a.localeCompare(b))));
		const appsChanged = apps.size !== this.appUnread.size || [...apps].some(([app, count], i) => [...this.appUnread][i]?.[0] !== app || this.appUnread.get(app) !== count);
		if (FOLDERS.some((folder) => counts[folder] !== this.folderUnread[folder]) || appsChanged) {
			this.folderUnread = counts;
			this.appUnread = apps;
			this.emit("folders");
		}
		const totals = unreadTotals(
			this.order.flatMap((chatId) => {
				const dialog = this.dialogs.get(chatId)?.dialog;
				return dialog === undefined ? [] : [dialog];
			}),
			now,
			this.settings.badgeMuted,
		);
		if (totals.messages !== this.totals.messages || totals.chats !== this.totals.chats) {
			this.totals = totals;
			this.emit("totals");
		}
		// A mute that ends while the app is open: unmute the row then.
		clearTimeout(this.muteTimer);
		if (nextMuteEnd !== 0 && !this.disposed) {
			this.muteTimer = setTimeout(() => this.refreshEntries(), Math.min((nextMuteEnd - now) * 1000 + 500, 2_147_000_000));
		}
	}

	// ------------------------------------------------------------- chats and users

	chat(chatId: number): Chat | null | undefined {
		return this.dialogs.get(chatId)?.chat ?? this.chats.get(chatId);
	}

	ensureChat(chatId: number): void {
		if (!this.chats.has(chatId) && this.dialogs.get(chatId)?.chat == null) void this.loadChat(chatId);
	}

	private async loadChat(chatId: number): Promise<void> {
		try {
			const chat = await this.source.chat(chatId);
			if (this.disposed) return;
			this.chats.set(chatId, chat);
			this.emit(`chat:${chatId}`);
		} catch (err) {
			this.reportError(err, `chat ${chatId}`);
		}
	}

	user(userId: number): User | undefined {
		return this.users.get(userId);
	}

	/** Asks for users not cached yet; they arrive in one batch. */
	wantUser(userId: number, force = false): void {
		if (userId === 0 || (!force && (this.users.has(userId) || this.wantedUsers.has(userId)))) return;
		this.wantedUsers.add(userId);
		if (this.usersScheduled) return;
		this.usersScheduled = true;
		queueMicrotask(() => void this.loadUsers());
	}

	private async loadUsers(): Promise<void> {
		this.usersScheduled = false;
		const ids = [...this.wantedUsers];
		this.wantedUsers.clear();
		if (ids.length === 0) return;
		try {
			const users = await this.source.users(ids);
			if (this.disposed) return;
			this.putUsers(users);
			const found = new Set(users.map((user) => user.id));
			const missing = ids.filter((id) => !found.has(id));
			const fetchUsers = this.options.fetchUsers;
			if (fetchUsers === undefined) return;
			for (let i = 0; i < missing.length; i += GET_USERS_MAX) {
				const fetched = await fetchUsers(missing.slice(i, i + GET_USERS_MAX));
				if (this.disposed) return;
				this.putUsers(fetched);
			}
		} catch (err) {
			this.reportError(err, "load users");
		}
	}

	private putUsers(users: readonly User[]): void {
		if (users.length === 0) return;
		for (const user of users) {
			this.users.set(user.id, this.shown(user));
			this.emit(`user:${user.id}`);
		}
		// Dialog rows waiting for one of them.
		let changed = false;
		for (const [chatId, view] of this.dialogs) {
			const filled = this.withKnownPeer(view);
			if (filled === view) continue;
			this.dialogs.set(chatId, filled);
			this.emit(`dialog:${chatId}`);
			changed = true;
		}
		if (changed) this.refreshEntries();
	}

	/** A deleted account under the name the UI shows for it. */
	private shown(user: User): User {
		const name = this.options.deletedName;
		return user.deleted === true && name !== undefined && user.name !== name ? { ...user, name } : user;
	}

	/** The view with its private chat's peer from the users this store knows, when the source had none (and a deleted peer named). */
	private withKnownPeer(view: DialogView): DialogView {
		if (view.peer !== null) {
			const peer = this.shown(view.peer);
			return peer === view.peer ? view : { ...view, peer };
		}
		if (view.chat?.type !== "private" || view.chat.peerUserId === 0) return view;
		const peer = this.users.get(view.chat.peerUserId);
		return peer === undefined ? view : { ...view, peer };
	}

	// ------------------------------------------------------------- typing

	/** Who is typing in the chat now; changes emit "typing". */
	typing(chatId: number): readonly ChatTyping[] {
		return this.typingByChat.get(chatId) ?? NO_TYPING;
	}

	private loadTyping(): void {
		this.source.typing().then(
			(list) => {
				const byChat = new Map<number, ChatTyping[]>();
				for (const typing of list) byChat.set(typing.chatId, [...(byChat.get(typing.chatId) ?? []), typing]);
				this.typingByChat = byChat;
				this.emit(EventKeys.typing);
			},
			(err: unknown) => this.reportError(err, "typing"),
		);
	}

	// ------------------------------------------------------------- connection

	/** The socket state corrected by the device's network state (connection-status.ts). */
	connectionState(): ConnectionState {
		return this.connection.get();
	}

	private refreshConnection(): void {
		this.source.connectionState().then(
			(state) => {
				if (this.disposed) return;
				this.connection.setCore(state);
				// Limits read offline are the defaults: ask the server again once connected.
				if (state === "connected" && this.limits?.fromServer !== true) this.limitsRefresh.run();
			},
			(err: unknown) => this.reportError(err, "connection state"),
		);
	}

	// ------------------------------------------------------------- media limits

	/** Upload limits (AppConfig); null until read. uploadSizeMax 0: media is off on this server. */
	mediaLimits(): MediaLimits | null {
		return this.limits;
	}

	private async loadLimits(): Promise<void> {
		try {
			const limits = await this.source.mediaLimits();
			if (this.disposed) return;
			const previous = this.limits;
			if (previous !== null && previous.uploadSizeMax === limits.uploadSizeMax && previous.albumSizeMax === limits.albumSizeMax && previous.fromServer === limits.fromServer) {
				return;
			}
			this.limits = limits;
			this.emit("mediaLimits");
		} catch (err) {
			this.reportError(err, "media limits");
		}
	}

	// ------------------------------------------------------------- message windows

	window(chatId: number): ChatWindow | undefined {
		return this.windows.get(chatId)?.window;
	}

	item(chatId: number, key: string): WindowItem | undefined {
		return this.windows.get(chatId)?.items.get(key);
	}

	/** Items of the window in order (for scans such as pending counts and topic filters). */
	items(chatId: number): WindowItem[] {
		const state = this.windows.get(chatId);
		if (state === undefined) return [];
		return state.window.keys.flatMap((key) => {
			const item = state.items.get(key);
			return item === undefined ? [] : [item];
		});
	}

	/**
	 * Opens (or reuses) the message window of a chat. `focusSeq` jumps to a
	 * message: at once when the window holds it, else the window is loaded
	 * around it instead of at the newest one.
	 */
	openWindow(chatId: number, focusSeq = 0, focusQuote: ReplyQuote | null = null): void {
		const existing = this.windows.get(chatId);
		// A jump focuses its message once. Opening the chat again without one has nothing to focus: the list
		// restores where the reader left it, and does not return to that message or flash it again.
		if (existing !== undefined && focusSeq === 0 && existing.window.focusSeq !== 0) existing.window = { ...existing.window, focusSeq: 0 };
		// Where the reader left the chat scrolled up (rememberPosition): it opens there again, as Telegram does.
		const keptSeq = focusSeq === 0 ? (this.positions.get(positionKey(chatId, 0))?.seq ?? 0) : 0;
		// A jump to a message the window holds needs no load: it lands at once, however busy the source is (a sync just after start).
		const heldSeq = focusSeq !== 0 ? focusSeq : keptSeq;
		if (existing !== undefined && heldSeq !== 0 && existing.window.status === "ready" && this.holds(existing, heldSeq)) {
			this.windows.delete(chatId);
			this.windows.set(chatId, existing);
			const view = this.sourceViews.get(chatId);
			this.unreadTracking.add(chatId);
			this.ownReads.delete(chatId);
			// An earlier jump still loading would take the view away from this one.
			if (existing.jump !== null) existing.generation++;
			this.setWindow(existing, {
				...existing.window,
				unreadFromSeq: view === undefined ? 0 : unreadFrom(view),
				openings: existing.window.openings + 1,
				...(focusSeq !== 0 && { focusSeq, focusQuote, focusToken: existing.window.focusToken + 1 }),
			});
			if (existing.window.live) existing.refresh.run();
			return;
		}
		if (existing !== undefined && focusSeq === 0 && keptSeq === 0) {
			// Most recently used last, so the oldest cached window is dropped first.
			this.windows.delete(chatId);
			this.windows.set(chatId, existing);
			// A kept window was read, or got new messages, since it was last
			// open: the divider goes after the read position again. The window
			// is kept only when it holds the newest messages and the divider.
			const view = this.sourceViews.get(chatId);
			const unreadFromSeq = view === undefined ? 0 : unreadFrom(view);
			const first = this.firstSeq(existing);
			if (this.listStatus === "ready" && existing.window.live && (unreadFromSeq === 0 || (first !== 0 && first <= unreadFromSeq))) {
				this.unreadTracking.add(chatId);
				this.ownReads.delete(chatId);
				this.setWindow(existing, { ...existing.window, unreadFromSeq, openings: existing.window.openings + 1 });
				existing.refresh.run();
				return;
			}
		}
		const state: WindowState = existing ?? {
			window: {
				chatId,
				keys: [],
				status: "loading",
				failure: null,
				hasOlder: false,
				hasNewer: false,
				live: true,
				loadingOlder: false,
				unreadFromSeq: 0,
				focusSeq: 0,
				focusQuote: null,
				focusToken: 0,
				openings: 0,
				newestToken: 0,
				pendingCount: 0,
			},
			items: new Map(),
			signatures: new Map(),
			generation: 0,
			jump: null,
			refresh: new Coalescer(() => this.reloadWindow(chatId), REFRESH_MIN_GAP_MS),
		};
		this.windows.set(chatId, state);
		while (this.windows.size > KEPT_WINDOWS) {
			const oldest = this.windows.keys().next().value;
			if (oldest === undefined || oldest === chatId) break;
			this.windows.delete(oldest);
		}
		// The unread divider needs the read position, which comes with the dialog list.
		void this.whenListReady().then(() => {
			if (this.disposed || this.windows.get(chatId) !== state) return;
			const view = this.sourceViews.get(chatId);
			this.unreadTracking.add(chatId);
			this.ownReads.delete(chatId);
			// Every opening recomputes the divider, so it is gone once the chat was read.
			const unreadFromSeq = view === undefined ? 0 : unreadFrom(view);
			state.window = { ...state.window, unreadFromSeq, openings: state.window.openings + 1 };
			const anchor = focusSeq !== 0 ? focusSeq : keptSeq !== 0 ? keptSeq : unreadFromSeq;
			if (anchor !== 0) {
				const load = this.load(chatId, { direction: "around", offsetSeq: anchor, limit: FIRST_PAGE }, "replace", focusSeq, focusQuote);
				if (focusSeq !== 0) {
					state.jump = load;
					void load.finally(() => {
						if (state.jump === load) state.jump = null;
					});
				}
			} else {
				void this.load(chatId, { direction: "older", offsetSeq: 0, limit: FIRST_PAGE }, "replace", 0);
			}
		});
	}

	loadOlder(chatId: number): void {
		const state = this.windows.get(chatId);
		if (state === undefined || !state.window.hasOlder || state.window.loadingOlder) return;
		const first = this.firstSeq(state);
		if (first === 0) return;
		this.setWindow(state, { ...state.window, loadingOlder: true });
		void this.load(chatId, { direction: "older", offsetSeq: first, limit: PAGE }, "prepend", 0);
	}

	loadNewer(chatId: number): void {
		const state = this.windows.get(chatId);
		if (state === undefined || !state.window.hasNewer) return;
		const last = this.lastSeq(state);
		void this.load(chatId, { direction: "newer", offsetSeq: last, limit: PAGE }, "append", 0);
	}

	/** Asks the open list to scroll to the newest message, loading it first when the window is elsewhere (Telegram: the open chat's row clicked again). */
	scrollToNewest(chatId: number): void {
		const state = this.windows.get(chatId);
		if (state === undefined) return;
		this.setWindow(state, { ...state.window, newestToken: state.window.newestToken + 1 });
		this.jumpToNewest(chatId);
	}

	/** Back to the newest messages (the "to bottom" button). */
	jumpToNewest(chatId: number): void {
		const state = this.windows.get(chatId);
		if (state === undefined) return;
		if (state.window.live) return;
		void this.load(chatId, { direction: "older", offsetSeq: 0, limit: FIRST_PAGE }, "replace", 0);
	}

	/**
	 * Remembers where the reader left a chat (or a forum topic) scrolled up:
	 * the first message on screen and how far its top was above the list's
	 * top; null when they left it at the newest message. Kept for this
	 * session only, like the windows.
	 */
	rememberPosition(chatId: number, topicId: number, position: KeptPosition | null): void {
		const key = positionKey(chatId, topicId);
		if (position === null) this.positions.delete(key);
		else this.positions.set(key, position);
	}

	position(chatId: number, topicId: number): KeptPosition | undefined {
		return this.positions.get(positionKey(chatId, topicId));
	}

	/** The window holds message `seq`. */
	private holds(state: WindowState, seq: number): boolean {
		for (const item of state.items.values()) if (item.kind === "message" && item.message.seq === seq) return true;
		return false;
	}

	private firstSeq(state: WindowState): number {
		for (const key of state.window.keys) {
			const item = state.items.get(key);
			if (item?.kind === "message") return item.message.seq;
		}
		return 0;
	}

	private lastSeq(state: WindowState): number {
		for (let i = state.window.keys.length - 1; i >= 0; i--) {
			const item = state.items.get(state.window.keys[i] ?? "");
			if (item?.kind === "message") return item.message.seq;
		}
		return 0;
	}

	private async reloadWindow(chatId: number): Promise<void> {
		const state = this.windows.get(chatId);
		// A jump the reader asked for goes first: superseded by this load, it would do nothing.
		while (state !== undefined && state.jump !== null) await state.jump;
		if (state === undefined || this.windows.get(chatId) !== state || state.window.status === "loading") return;
		if (state.window.live) {
			const count = state.window.keys.length;
			const limit = Math.min(MAX_WINDOW, Math.max(FIRST_PAGE, count + 1));
			await this.load(chatId, { direction: "older", offsetSeq: 0, limit }, "replace", 0);
		} else {
			const first = this.firstSeq(state);
			const limit = Math.min(MAX_WINDOW, Math.max(PAGE, state.window.keys.length));
			await this.load(chatId, { direction: "newer", offsetSeq: Math.max(0, first - 1), limit }, "keep", 0);
		}
	}

	private async load(
		chatId: number,
		request: HistoryRequest,
		mode: "replace" | "prepend" | "append" | "keep",
		focusSeq: number,
		focusQuote: ReplyQuote | null = null,
	): Promise<void> {
		const state = this.windows.get(chatId);
		if (state === undefined) return;
		const generation = ++state.generation;
		let view;
		try {
			view = await this.source.history(chatId, request);
		} catch (err) {
			this.reportError(err, `history ${chatId}`);
			if (this.windows.get(chatId) === state && generation === state.generation) {
				this.setWindow(state, { ...state.window, status: "ready", failure: "retryable", loadingOlder: false });
			}
			return;
		}
		if (this.disposed || this.windows.get(chatId) !== state || generation !== state.generation) return;

		const incoming: WindowItem[] = [
			...view.messages.map((message): WindowItem => ({ kind: "message", message })),
			...view.pending.map((pending): WindowItem => ({ kind: "pending", pending })),
		];
		const keyOf = (item: WindowItem): string =>
			item.kind === "message" ? messageKey(item.message) : pendingKey(item.pending);
		let keys: string[];
		let hasOlder = view.hasOlder;
		let hasNewer = view.hasNewer;
		const previous = state.window.keys;
		if (mode === "prepend") {
			const fresh = incoming.filter((item) => item.kind === "message").map(keyOf);
			const known = new Set(previous);
			keys = [...fresh.filter((key) => !known.has(key)), ...previous];
			hasNewer = state.window.hasNewer;
			if (keys.length > MAX_WINDOW) {
				keys = keys.slice(0, MAX_WINDOW);
				hasNewer = true;
			}
		} else if (mode === "append") {
			const known = new Set(previous);
			keys = [...previous, ...incoming.map(keyOf).filter((key) => !known.has(key))];
			hasOlder = state.window.hasOlder || keys.length > MAX_WINDOW;
			if (keys.length > MAX_WINDOW) keys = keys.slice(keys.length - MAX_WINDOW);
		} else {
			keys = incoming.map(keyOf);
			if (mode === "keep") hasOlder = state.window.hasOlder;
		}

		const items = new Map(state.items);
		const changed: string[] = [];
		for (const item of incoming) {
			const key = keyOf(item);
			items.set(key, item);
			const signature = itemSignature(item);
			if (state.signatures.get(key) !== signature) {
				state.signatures.set(key, signature);
				changed.push(key);
			}
		}
		const keep = new Set(keys);
		for (const key of [...items.keys()]) {
			if (!keep.has(key)) {
				items.delete(key);
				state.signatures.delete(key);
			}
		}
		state.items = items;
		for (const item of incoming) {
			if (item.kind === "message" && item.message.fromId !== this.selfId) this.wantUser(item.message.fromId);
			if (item.kind === "message" && item.message.forward !== null) this.wantUser(item.message.forward.fromUserId);
		}

		const next: ChatWindow = {
			...state.window,
			keys: sameKeys(keys, previous) ? previous : keys,
			status: "ready",
			failure: view.failure,
			hasOlder,
			hasNewer,
			live: !hasNewer,
			loadingOlder: mode === "prepend" ? false : state.window.loadingOlder,
			focusSeq: mode === "replace" && focusSeq !== 0 ? focusSeq : state.window.focusSeq,
			focusQuote: mode === "replace" && focusSeq !== 0 ? focusQuote : state.window.focusQuote,
			focusToken: mode === "replace" && focusSeq !== 0 ? state.window.focusToken + 1 : state.window.focusToken,
			pendingCount: view.pending.length,
		};
		this.setWindow(state, next);
		for (const key of changed) this.emit(`item:${chatId}:${key}`);
	}

	private setWindow(state: WindowState, next: ChatWindow): void {
		const prev = state.window;
		const changed = (Object.keys(next) as (keyof ChatWindow)[]).some((key) => next[key] !== prev[key]);
		if (!changed) return;
		state.window = next;
		this.emit(`window:${next.chatId}`);
	}

	// ------------------------------------------------------------- single messages

	/** A message by seq: from the open window, else from a lookup cache. */
	message(chatId: number, seq: number): StoredMessage | null | undefined {
		const state = this.windows.get(chatId);
		if (state !== undefined) {
			for (const item of state.items.values()) {
				if (item.kind === "message" && item.message.seq === seq) return item.message;
			}
		}
		return this.lookups.get(`${chatId}:${seq}`);
	}

	/** Loads a message outside the window (reply quote, pinned bar). */
	wantMessage(chatId: number, seq: number): void {
		const key = `${chatId}:${seq}`;
		if (seq === 0 || this.lookups.has(key) || this.lookupsInFlight.has(key)) return;
		if (this.message(chatId, seq) !== undefined) return;
		this.lookupsInFlight.add(key);
		const settle = (found: StoredMessage | null): void => {
			if (this.disposed) return;
			this.lookups.set(key, found);
			if (found !== null && found.fromId !== this.selfId) this.wantUser(found.fromId);
			this.emit(`lookup:${key}`);
		};
		// A message the device already stores shows at once; only one it lacks is asked of the server (a history request round trip).
		this.source
			.localMessage(chatId, seq)
			.catch(() => null)
			.then((local) => {
				if (local !== null) {
					settle(local);
					return undefined;
				}
				return this.source.history(chatId, { direction: "around", offsetSeq: seq, limit: 1 }).then((view) => settle(view.messages.find((m) => m.seq === seq) ?? null));
			})
			.catch((err: unknown) => this.reportError(err, `message ${key}`))
			.finally(() => this.lookupsInFlight.delete(key));
	}

	private dropLookups(chatId: number): void {
		const prefix = `${chatId}:`;
		for (const key of [...this.lookups.keys()]) {
			if (key.startsWith(prefix)) {
				this.lookups.delete(key);
				this.emit(`lookup:${key}`);
			}
		}
	}
}
