// The user's contact profiles ("Danh bạ" › Telegram, Zalo), so the contacts
// screen, the person card, the info column and the AI box agree. What was
// listed shows at once and is listed again whenever a first screen uses it,
// the window shows again, the account was synced anew, or the server says a
// profile changed (UpdateContactProfile, EventKeys.contactProfiles): a hint
// missed while no screen listened, or lost, is made up for. A list asked for
// before a change made here never shows over it. One store per
// transport and user. Separate from the privacy contacts (contacts.ts).
import { EventKeys, type EventBus } from "@achoo254/chat-core";
import type { Transport } from "@connectrpc/connect";
import { useEffect, useSyncExternalStore } from "react";
import type { ContactApp, ContactProfile, ProfileInput, ReplyAssistantApi } from "./reply-assistant-api.ts";
import { replyAssistantClient } from "./reply-assistant-client.ts";
import { useServices } from "./services.tsx";

export interface ProfilesSnapshot {
	readonly status: "idle" | "loading" | "ready" | "error";
	readonly byId: ReadonlyMap<number, ContactProfile>;
}

const collator = new Intl.Collator("vi", { sensitivity: "base" });

/** One app's profiles by name (Vietnamese collation). */
export function profilesOf(snapshot: ProfilesSnapshot, app: ContactApp): ContactProfile[] {
	return [...snapshot.byId.values()].filter((p) => p.app === app).sort((a, b) => collator.compare(a.displayName, b.displayName) || a.userId - b.userId);
}

export class ProfilesStore {
	private current: ProfilesSnapshot = { status: "idle", byId: new Map() };
	private loading: Promise<void> | null = null;
	/** A change arrived while a load ran: that load's answer may be older, so load again after it. */
	private stale = false;
	/** Changes made here: a list asked for before the last one may be older than it. */
	private writes = 0;
	private users = 0;
	private release: () => void = () => undefined;
	private readonly listeners = new Set<() => void>();
	private readonly writeListeners = new Set<() => void>();

	constructor(readonly api: ReplyAssistantApi) {}

	snapshot = (): ProfilesSnapshot => this.current;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	/** Hears of the changes made on this device, whose hint from the server may be lost. */
	onWrite(listener: () => void): () => void {
		this.writeListeners.add(listener);
		return () => this.writeListeners.delete(listener);
	}

	/** A component shows the profiles: the first one lists them, and they are kept current until the last one is gone. */
	use(events: EventBus | null): () => void {
		if (++this.users === 1) {
			const again = () => void this.load(true);
			const shown = () => {
				if (document.visibilityState === "visible") again();
			};
			const offs = [events?.subscribe(EventKeys.contactProfiles, again), events?.subscribe(EventKeys.accountReset, again)];
			document.addEventListener("visibilitychange", shown);
			this.release = () => {
				for (const off of offs) off?.();
				document.removeEventListener("visibilitychange", shown);
			};
			again();
		}
		return () => {
			if (--this.users === 0) this.release();
		};
	}

	/** Lists the profiles once; `force` lists them again (a change, a retry). */
	load(force = false): Promise<void> {
		if (this.loading !== null) {
			if (force) this.stale = true;
			return this.loading;
		}
		if (!force && this.current.status === "ready") return Promise.resolve();
		// Only a first load shows as loading: a retry after an error keeps what is shown until it answers.
		if (this.current.status === "idle") this.set({ ...this.current, status: "loading" });
		this.loading = (async () => {
			const writes = this.writes;
			try {
				const list = await this.api.profiles();
				if (writes === this.writes) this.show(list);
				else this.stale = true;
			} catch {
				// A list shown already stays: only a first load that failed says so.
				if (this.current.status !== "ready") this.set({ ...this.current, status: "error" });
			} finally {
				this.loading = null;
			}
			if (this.stale) {
				this.stale = false;
				await this.load(true);
			}
		})();
		return this.loading;
	}

	/** The profile as the server has it now; undefined when there is none. Throws when it cannot be read. */
	async latest(userId: number): Promise<ContactProfile | undefined> {
		const writes = this.writes;
		const list = await this.api.profiles();
		if (writes === this.writes) {
			// Newer than any list still on its way.
			this.writes++;
			this.show(list);
		}
		return list.find((p) => p.userId === userId);
	}

	async save(input: ProfileInput): Promise<ContactProfile> {
		const profile = await this.api.upsertProfile(input);
		this.put(profile);
		this.wrote();
		return profile;
	}

	async remove(userId: number): Promise<void> {
		await this.api.deleteProfile(userId);
		const byId = new Map(this.current.byId);
		byId.delete(userId);
		this.set({ ...this.current, byId });
		this.wrote();
	}

	/** A profile the server answered a change with, unless a newer one shows; one of an older server has no revision to compare. */
	private put(profile: ContactProfile): void {
		const shown = this.current.byId.get(profile.userId)?.revision;
		if (shown !== undefined && profile.revision !== undefined && shown > profile.revision) return;
		const byId = new Map(this.current.byId);
		byId.set(profile.userId, profile);
		this.set({ ...this.current, byId });
	}

	private wrote(): void {
		this.writes++;
		if (this.users > 0) void this.load(true);
		for (const listener of [...this.writeListeners]) listener();
	}

	private show(list: readonly ContactProfile[]): void {
		this.set({ status: "ready", byId: new Map(list.map((p) => [p.userId, p])) });
	}

	private set(next: ProfilesSnapshot): void {
		this.current = next;
		for (const listener of [...this.listeners]) listener();
	}
}

const stores = new WeakMap<Transport, { readonly userId: number; readonly store: ProfilesStore }>();

/** The store of `userId`: the transport outlives a change of the signed-in user, what one user saw does not. */
export function profilesStore(transport: Transport, userId: number): ProfilesStore {
	const held = stores.get(transport);
	if (held?.userId === userId) return held.store;
	const store = new ProfilesStore(replyAssistantClient(transport));
	stores.set(transport, { userId, store });
	return store;
}

/** The change hints of the session; null in screens that run without messaging. */
export function eventsOf(services: ReturnType<typeof useServices>): EventBus | null {
	return "source" in services ? services.source.events : null;
}

/** The profiles, listed anew on first use and kept current while shown. */
export function useContactProfiles(): [ProfilesStore, ProfilesSnapshot] {
	const services = useServices();
	const store = profilesStore(services.transport, services.self.id);
	const events = eventsOf(services);
	useEffect(() => store.use(events), [store, events]);
	return [store, useSyncExternalStore(store.subscribe, store.snapshot)];
}
