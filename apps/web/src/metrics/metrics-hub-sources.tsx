// «Nguồn Kinh doanh» of Knowledge › Nguồn dữ liệu (ADR 0040): every source of
// every metric board, one block per board, added and changed here with the
// metric boards' own dialogs («Thêm nguồn», «Dạy mẫu», versions, webhook,
// notes). Shows nothing while metric boards are off for this user
// (GetMetricsStatus). Loaded with its styles when the page opens.
import { useEffect } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { useServices } from "../messaging/data/services.tsx";
import type { Board } from "./metrics-api.ts";
import { metricsClient } from "./metrics-client.ts";
import { BoardContext, errorText, useLoad, type BoardContextValue } from "./metrics-data.ts";
import { noteMetricsStatus, refreshSourceChats } from "./metrics-gate.ts";
import { onMetricsChanged, requestAddSource } from "./metrics-host.tsx";
import { formatDay, todayInSaigon } from "./metrics-model.ts";
import { BoardSources } from "./metrics-sources.tsx";
import { useMetricsCopy } from "./use-metrics-copy.ts";
import "./metrics.css";

export interface BusinessSourcesProps {
	/** The group's heading and what it is for, in Knowledge's words. */
	readonly title: string;
	readonly lede: string;
}

export default function BusinessSources({ title, lede }: BusinessSourcesProps) {
	const copy = useMetricsCopy();
	const { transport, self } = useServices();
	const api = metricsClient(transport);
	const [status] = useLoad("hub:status", async () => {
		const enabled = await api.status();
		noteMetricsStatus(transport, self.id, enabled);
		return enabled;
	});
	const enabled = status.kind === "ready" && status.data;
	const [boards, reloadBoards] = useLoad(enabled ? "hub:boards" : "hub:off", () => (enabled ? api.boards() : Promise.resolve([] as readonly Board[])));
	// Off, or not known yet (a failed status check hides it too): the group does not show.
	if (!enabled) return null;
	return (
		<section className="kb-sources-group mb-hub" aria-labelledby="kb-sources-business">
			<h2 id="kb-sources-business">{title}</h2>
			<p className="muted">{lede}</p>
			{boards.kind === "loading" && (
				<p className="mb-muted" role="status">
					{copy.loading}
				</p>
			)}
			{boards.kind === "error" && (
				<div className="mb-hub-state" role="alert">
					<p>{copy.loadFailed}</p>
					<button type="button" className="btn" onClick={reloadBoards}>
						{copy.retry}
					</button>
				</div>
			)}
			{boards.kind === "ready" &&
				(boards.data.length === 0 ? (
					<p className="mb-muted">{copy.board.emptyBody}</p>
				) : (
					boards.data.map((board) => <HubBoard key={board.id} board={board} boards={boards.data} reloadBoards={reloadBoards} />)
				))}
		</section>
	);
}

/** One board's sources, with the board's context the source cards and their dialogs read. */
function HubBoard({ board, boards, reloadBoards }: { board: Board; boards: readonly Board[]; reloadBoards: () => void }) {
	const copy = useMetricsCopy();
	const { locale } = useI18n();
	const { transport, self, toasts } = useServices();
	const api = metricsClient(transport);
	const [sources, reloadSources] = useLoad(`hub:sources:${board.id}`, () => api.sources(board.id));
	useEffect(
		() =>
			onMetricsChanged(() => {
				reloadSources();
				refreshSourceChats(transport, self.id);
			}),
		[reloadSources, transport, self.id],
	);
	if (sources.kind === "loading") {
		return (
			<p className="mb-muted" role="status">
				{copy.loading}
			</p>
		);
	}
	if (sources.kind === "error") {
		return (
			<div className="mb-hub-state" role="alert">
				<p>{copy.loadFailed}</p>
				<button type="button" className="btn" onClick={reloadSources}>
					{copy.retry}
				</button>
			</div>
		);
	}
	// The source cards read the board, its sources and the calls; figures and the period are the boards' pages' own.
	const value: BoardContextValue = {
		api,
		copy,
		locale,
		board,
		boards,
		sources: sources.data,
		metrics: [],
		period: { view: "month", date: formatDay(todayInSaigon(new Date())) },
		reloadSources,
		reloadMetrics: () => undefined,
		reloadBoards,
		openAddSource: (start) => requestAddSource({ ...start, boardId: start.boardId === 0 ? board.id : start.boardId }),
		toast: (text) => toasts.show(text),
		errorText: (err) => errorText(copy, err),
	};
	return (
		<BoardContext value={value}>
			<BoardSources />
		</BoardContext>
	);
}
