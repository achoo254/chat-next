// The pages of metric boards: /metrics (the last board, or none yet),
// /metrics/<board> (its overview) and /metrics/<board>/<tab>.
import { paths } from "../router.tsx";

export const METRICS_TABS = ["overview", "points", "analyses", "sources", "metrics", "settings"] as const;
export type MetricsTab = (typeof METRICS_TABS)[number];

export interface MetricsView {
	/** 0: no board named in the path. */
	readonly boardId: number;
	readonly tab: MetricsTab;
}

function isTab(value: string | undefined): value is MetricsTab {
	return METRICS_TABS.some((tab) => tab === value);
}

/** The page a path after /metrics names; null when it names none. */
export function parseMetricsView(rest: readonly string[]): MetricsView | null {
	if (rest.length === 0) return { boardId: 0, tab: "overview" };
	const id = Number(rest[0]);
	if (!Number.isSafeInteger(id) || id <= 0 || rest.length > 2) return null;
	if (rest.length === 1) return { boardId: id, tab: "overview" };
	const tab = rest[1];
	return isTab(tab) ? { boardId: id, tab } : null;
}

export const metricsPaths = {
	board: (boardId: number, tab: MetricsTab = "overview") => paths.metrics(tab === "overview" ? `/${boardId}` : `/${boardId}/${tab}`),
};
