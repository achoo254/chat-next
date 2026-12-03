// State shared by the metric boards screens: one loader hook and the
// context of the open board.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { MetricsError, type Board, type BoardMetric, type MetricsApi, type Source, type ViewPeriod } from "./metrics-api.ts";
import type { MetricsCopy } from "./copy-vi.ts";
import type { AddSourceStart } from "./metrics-host.tsx";

export type Load<T> = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: MetricsError } | { readonly kind: "ready"; readonly data: T };

/** Runs run when key changes (or reload is called) and keeps the last answer; a stale answer is dropped. */
export function useLoad<T>(key: string, run: () => Promise<T>): [Load<T>, () => void] {
	const [state, setState] = useState<{ readonly key: string; readonly load: Load<T> }>({ key, load: { kind: "loading" } });
	const [attempt, setAttempt] = useState(0);
	const runRef = useRef(run);
	useEffect(() => {
		runRef.current = run;
	});
	useEffect(() => {
		let active = true;
		runRef.current().then(
			(data) => {
				if (active) setState({ key, load: { kind: "ready", data } });
			},
			(err: unknown) => {
				if (active) setState({ key, load: { kind: "error", error: err instanceof MetricsError ? err : new MetricsError("other") } });
			},
		);
		return () => {
			active = false;
		};
	}, [key, attempt]);
	const reload = useCallback(() => setAttempt((n) => n + 1), []);
	const load: Load<T> = state.key === key ? state.load : { kind: "loading" };
	return [load, reload];
}

export interface Period {
	readonly view: ViewPeriod;
	/** YYYY-MM-DD of a day inside the period. */
	readonly date: string;
}

export interface BoardContextValue {
	readonly api: MetricsApi;
	readonly copy: MetricsCopy;
	readonly locale: string;
	readonly board: Board;
	readonly boards: readonly Board[];
	readonly sources: readonly Source[];
	readonly metrics: readonly BoardMetric[];
	readonly period: Period;
	reloadSources(): void;
	reloadMetrics(): void;
	reloadBoards(): void;
	openAddSource(start: AddSourceStart): void;
	toast(text: string): void;
	/** The text of a failed call. */
	errorText(err: unknown): string;
}

export const BoardContext = createContext<BoardContextValue | null>(null);

export function useBoard(): BoardContextValue {
	const value = useContext(BoardContext);
	if (value === null) throw new Error("useBoard must be used inside <BoardContext>");
	return value;
}

/** The name of a source of the board ("" when gone). */
export function sourceName(sources: readonly Source[], id: number): string {
	return sources.find((s) => s.id === id)?.name ?? "";
}

/** The text of a failed call, in the screens' language. */
export function errorText(copy: MetricsCopy, err: unknown): string {
	if (err instanceof MetricsError) return copy.errors[err.kind] ?? copy.saveFailed;
	return copy.saveFailed;
}
