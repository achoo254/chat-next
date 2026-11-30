// The user's contact profiles ("Danh bạ" › Telegram, Zalo): listed once on
// first use and again whenever the server says one changed
// (UpdateContactProfile, EventKeys.contactProfiles), so the contacts screen,
// the person card, the info column and the AI box agree. One store per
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
	private readonly listeners = new Set<() => void>();

	constructor(readonly api: ReplyAssistantApi) {}

	snapshot = (): ProfilesSnapshot => this.current;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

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
			try {
				const list = await this.api.profiles();
				this.set({ status: "ready", byId: new Map(list.map((p) => [p.userId, p])) });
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

	async save(input: ProfileInput): Promise<ContactProfile> {
		const profile = await this.api.upsertProfile(input);
		this.put(profile);
		return profile;
	}

	async remove(userId: number): Promise<void> {
		await this.api.deleteProfile(userId);
		const byId = new Map(this.current.byId);
		byId.delete(userId);
		this.set({ ...this.current, byId });
	}

	/** A profile the server returned (GetChatAnalysis brings the chat's people too). */
	put(profile: ContactProfile): void {
		const byId = new Map(this.current.byId);
		byId.set(profile.userId, profile);
		this.set({ ...this.current, byId });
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

/** The profiles, listed on first use and kept current while shown. */
export function useContactProfiles(): [ProfilesStore, ProfilesSnapshot] {
	const services = useServices();
	const store = profilesStore(services.transport, services.self.id);
	const events = eventsOf(services);
	useEffect(() => {
		void store.load();
		return events?.subscribe(EventKeys.contactProfiles, () => void store.load(true));
	}, [store, events]);
	return [store, useSyncExternalStore(store.subscribe, store.snapshot)];
}
