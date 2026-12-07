// The Knowledge screens' data: each list or document is asked for once and
// shared by every screen that shows it; a change made here reloads what it
// touched, keeping the old value on screen until the new one is in.
import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import { KbError, type KbApi, type KbStatus } from "./kb-api.ts";

export type Query<T> =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: KbError }
	| { readonly status: "ready"; readonly value: T; readonly reloading: boolean };

interface Entry {
	state: Query<unknown>;
	fetch: () => Promise<unknown>;
	readonly listeners: Set<() => void>;
	/** Bumped by every load: an older answer arriving late is dropped. */
	generation: number;
}

const LOADING: Query<never> = { status: "loading" };

function asKbError(err: unknown): KbError {
	return err instanceof KbError ? err : new KbError("other", err instanceof Error ? err.message : String(err));
}

export class KbData {
	private readonly entries = new Map<string, Entry>();

	constructor(readonly api: KbApi) {}

	private entry(key: string, fetch: () => Promise<unknown>): Entry {
		let entry = this.entries.get(key);
		if (entry === undefined) {
			entry = { state: LOADING, fetch, listeners: new Set(), generation: 0 };
			this.entries.set(key, entry);
			this.load(entry);
		}
		return entry;
	}

	private load(entry: Entry): void {
		const generation = ++entry.generation;
		if (entry.state.status === "ready") this.set(entry, { ...entry.state, reloading: true });
		else if (entry.state.status === "error") this.set(entry, LOADING);
		entry.fetch().then(
			(value) => {
				if (entry.generation === generation) this.set(entry, { status: "ready", value, reloading: false });
			},
			(err: unknown) => {
				if (entry.generation === generation) this.set(entry, { status: "error", error: asKbError(err) });
			},
		);
	}

	private set(entry: Entry, state: Query<unknown>): void {
		entry.state = state;
		for (const listener of entry.listeners) listener();
	}

	/** The current state of `key`, starting its first load. */
	state<T>(key: string, fetch: () => Promise<T>): Query<T> {
		// One fetch per key: the key names the call, so the value is this T.
		return this.entry(key, fetch).state as Query<T>;
	}

	subscribe(key: string, fetch: () => Promise<unknown>, listener: () => void): () => void {
		const entry = this.entry(key, fetch);
		entry.listeners.add(listener);
		return () => entry.listeners.delete(listener);
	}

	/** Loads the keys again (those starting with a prefix ending in ":" too); keys nobody loaded yet are left alone. */
	reload(...keys: readonly string[]): void {
		for (const [key, entry] of this.entries) {
			if (keys.some((k) => key === k || (k.endsWith(":") && key.startsWith(k)))) this.load(entry);
		}
	}

	/** Loads `key` again if its last load failed. */
	retryFailed(key: string): void {
		const entry = this.entries.get(key);
		if (entry?.state.status === "error") this.load(entry);
	}

	/** Forgets a key, so its next reader asks again (a document moved to the trash). */
	forget(key: string): void {
		this.entries.delete(key);
	}
}

const shared = new WeakMap<KbApi, KbData>();

/** One cache per client, shared by the Knowledge screens and the save dialog of the message menu. */
export function kbDataFor(api: KbApi): KbData {
	let data = shared.get(api);
	if (data === undefined) {
		data = new KbData(api);
		shared.set(api, data);
	}
	return data;
}

/** The keys of the shared lists, which writes reload. */
export const KEYS = {
	status: "status",
	documents: "documents",
	collections: "collections",
	pins: "pins",
	trash: "trash",
	topicArt: "topic-art",
	document: (id: string) => `document:${id}`,
	documentPrefix: "document:",
} as const;

export interface KbContextValue {
	readonly data: KbData;
	readonly api: KbApi;
	readonly selfId: number;
	/** The last status the server gave; the screen does not render before the first. */
	readonly status: KbStatus;
}

export const KbContext = createContext<KbContextValue | null>(null);

export function useKb(): KbContextValue {
	const value = useContext(KbContext);
	if (value === null) throw new Error("useKb must be used inside the Knowledge screen");
	return value;
}

/** A shared list or document; `key` names the call made by `fetch`. */
export function useKbQuery<T>(key: string, fetch: (api: KbApi) => Promise<T>): Query<T> {
	const { data, api } = useKb();
	const run = () => fetch(api);
	const state = useSyncExternalStore(
		(listener) => data.subscribe(key, run, listener),
		() => data.state(key, run),
	);
	// A key that failed before (an error screen left) loads again when a screen comes back to it.
	useEffect(() => data.retryFailed(key), [data, key]);
	return state;
}

export function useDocuments() {
	return useKbQuery(KEYS.documents, (api) => api.documents());
}

export function useCollections() {
	return useKbQuery(KEYS.collections, (api) => api.collections());
}

export function usePins() {
	return useKbQuery(KEYS.pins, (api) => api.pins());
}

export function useTrash() {
	return useKbQuery(KEYS.trash, (api) => api.trash());
}

export function useDocument(id: string) {
	return useKbQuery(KEYS.document(id), (api) => api.document(id));
}

export function useTopicArt() {
	return useKbQuery(KEYS.topicArt, (api) => api.topicArt());
}
