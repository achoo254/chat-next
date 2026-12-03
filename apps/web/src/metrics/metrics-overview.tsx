// Tổng quan: the pinned metrics as tiles (dragged to reorder), the line
// chart of the first one against the previous period, «Cần chú ý» (open
// alerts and periods where sources differ) and every metric in a table with
// its sources. A source filter shows one source's own figures. A period
// still running is compared like for like (to the same day), and says so.
import { useState, type DragEvent } from "react";
import { navigate } from "../router.tsx";
import type { Alert, BoardMetric, OverviewRow, Source } from "./metrics-api.ts";
import { MetricsChart } from "./metrics-chart.tsx";
import { sourceName, useBoard, useLoad } from "./metrics-data.ts";
import { changeTone, formatChange, formatPercent, formatValue, moveItem, periodRunning, todayInSaigon } from "./metrics-model.ts";
import { metricsPaths } from "./metrics-paths.ts";

export function OverviewTab() {
	const { api, board, period, copy, locale, sources, metrics } = useBoard();
	const [load, reload] = useLoad(`overview:${board.id}:${period.view}:${period.date}`, () => api.overview(board.id, period.view, period.date));
	const [filter, setFilter] = useState(0);
	const [arranging, setArranging] = useState(false);
	if (load.kind === "loading") return <p className="mb-state">{copy.loading}</p>;
	if (load.kind === "error") {
		return (
			<div className="mb-state" role="alert">
				<p>{copy.loadFailed}</p>
				<button type="button" className="btn" onClick={reload}>
					{copy.retry}
				</button>
			</div>
		);
	}
	const rows = load.data.rows;
	const valueOf = (row: OverviewRow): string => (filter === 0 ? row.value : (row.sources.find((s) => s.sourceId === filter)?.value ?? ""));
	const pinned = rows.filter((r) => r.metric.settings.pinned);
	const chartRow = pinned[0] ?? rows[0];
	const today = todayInSaigon(new Date());
	const toDate = rows.some((r) => periodRunning(r.periodStart, r.period, today));
	return (
		<div className="mb-page">
			{(sources.length > 1 || pinned.length > 1) && (
				<div className="mb-filters">
					{sources.length > 1 && (
						<div className="mb-filters" role="group" aria-label={copy.overview.sourceFilter}>
							<span className="mb-muted">{copy.overview.sourceFilter}</span>
							<button type="button" className="mb-pill" aria-pressed={filter === 0} onClick={() => setFilter(0)}>
								{copy.overview.allSources}
							</button>
							{sources.map((s) => (
								<button key={s.id} type="button" className="mb-pill" aria-pressed={filter === s.id} onClick={() => setFilter(s.id)}>
									{s.name}
								</button>
							))}
						</div>
					)}
					<span className="mb-grow" />
					{pinned.length > 1 && (
						<button type="button" className="btn btn-sm" aria-pressed={arranging} onClick={() => setArranging(!arranging)}>
							{arranging ? copy.overview.arrangeDone : copy.overview.arrange}
						</button>
					)}
				</div>
			)}
			{pinned.length === 0 ? (
				<div className="mb-card mb-empty-tiles">
					<b>{copy.overview.noTilesTitle}</b>
					<span className="mb-muted">{copy.overview.noTilesBody}</span>
				</div>
			) : (
				<Tiles rows={pinned} all={metrics} valueOf={valueOf} draggable={arranging} />
			)}
			<div className="mb-row2">
				<section className="mb-card" aria-labelledby="mb-chart-title">
					{chartRow === undefined ? (
						<p className="mb-muted">{copy.overview.noChart}</p>
					) : (
						<>
							<h3 id="mb-chart-title">{copy.overview.chart(chartRow.metric.settings.name)}</h3>
							<ChartFor row={chartRow} />
						</>
					)}
				</section>
				<section className="mb-card" aria-labelledby="mb-attention">
					<h3 id="mb-attention">{copy.overview.attention}</h3>
					<Attention alerts={load.data.alerts} rows={rows} sources={sources} />
				</section>
			</div>
			<section className="mb-card" aria-labelledby="mb-table">
				<h3 id="mb-table">{copy.overview.table}</h3>
				{rows.length === 0 ? (
					<p className="mb-muted">{copy.overview.noMetrics}</p>
				) : (
					<div className="mb-table-wrap">
						<table className="mb-table">
							<thead>
								<tr>
									<th>{copy.overview.metric}</th>
									<th className="n">{copy.overview.value}</th>
									<th className="n">{toDate ? copy.overview.previousToDate : copy.overview.previous}</th>
									<th className="n mb-wide">{copy.overview.yearAgo}</th>
									<th className="n mb-wide">{copy.overview.yearToDate}</th>
									<th className="mb-wide">{copy.overview.sources}</th>
								</tr>
							</thead>
							<tbody>
								{rows.map((row) => (
									<tr key={row.metric.id}>
										<td>
											{row.metric.settings.name}
											{row.conflict && <span className="mb-chip warn">{copy.overview.conflict}</span>}
										</td>
										<td className="n">{formatValue(valueOf(row), row.metric.settings.unit, locale)}</td>
										<td className={`n ${changeTone(row.previous)}`}>{formatChange(row.previous, locale, copy.overview.new) || copy.none}</td>
										<td className={`n mb-wide ${changeTone(row.yearAgo)}`}>{formatChange(row.yearAgo, locale, copy.overview.new) || copy.none}</td>
										<td className="n mb-wide">{formatValue(row.yearToDate, row.metric.settings.unit, locale)}</td>
										<td className="mb-wide mb-src">{row.sources.map((s) => sourceName(sources, s.sourceId)).join(", ") || copy.none}</td>
									</tr>
								))}
							</tbody>
						</table>
						{toDate && <p className="mb-muted mb-small">{copy.overview.toDateNote}</p>}
					</div>
				)}
			</section>
		</div>
	);
}

function Tiles({
	rows,
	all,
	valueOf,
	draggable,
}: {
	rows: readonly OverviewRow[];
	all: readonly BoardMetric[];
	valueOf: (row: OverviewRow) => string;
	draggable: boolean;
}) {
	const { api, board, copy, locale, reloadMetrics, toast, errorText } = useBoard();
	const [order, setOrder] = useState<readonly OverviewRow[] | null>(null);
	const [dragging, setDragging] = useState(-1);
	const shown = order ?? rows;
	const today = todayInSaigon(new Date());
	const save = (next: readonly OverviewRow[]) => {
		setOrder(next);
		const ids = [...next.map((r) => r.metric.id), ...all.filter((m) => !m.settings.pinned).map((m) => m.id)];
		api.reorder(board.id, ids).then(reloadMetrics, (err: unknown) => {
			setOrder(null);
			toast(errorText(err));
		});
	};
	const move = (from: number, to: number) => save(moveItem(shown, from, to));
	const onDrop = (index: number) => (event: DragEvent) => {
		event.preventDefault();
		if (dragging >= 0) move(dragging, index);
		setDragging(-1);
	};
	return (
		<div className="mb-tiles" aria-describedby={draggable ? "mb-drag-hint" : undefined}>
			{draggable && (
				<p id="mb-drag-hint" className="sr-only">
					{copy.overview.dragHint}
				</p>
			)}
			{shown.map((row, index) => {
				const s = row.metric.settings;
				return (
					<article
						key={row.metric.id}
						className={`mb-card mb-tile${dragging === index ? " dragging" : ""}`}
						draggable={draggable}
						onDragStart={() => setDragging(index)}
						onDragOver={(event) => {
							if (draggable) event.preventDefault();
						}}
						onDrop={onDrop(index)}
						onDragEnd={() => setDragging(-1)}
					>
						<div className="mb-tile-label">{s.name}</div>
						<div className="mb-tile-value">{formatValue(valueOf(row), s.unit, locale)}</div>
						{row.targetPercent !== null ? (
							<>
								<div className={row.targetPercent >= 100 ? "up" : "mb-muted"}>
									{copy.overview.target(formatPercent(row.targetPercent, locale), formatValue(s.target, s.unit, locale))}
								</div>
								<div className="mb-progress" aria-hidden="true">
									<i style={{ width: `${Math.max(0, Math.min(100, row.targetPercent))}%` }} />
								</div>
							</>
						) : (
							row.previous.available && (
								<div className={changeTone(row.previous) || "mb-muted"}>
									{(periodRunning(row.periodStart, row.period, today) ? copy.overview.vsPreviousToDate : copy.overview.vsPrevious)(
										formatChange(row.previous, locale, copy.overview.new),
									)}
								</div>
							)
						)}
						{draggable && (
							<div className="mb-tile-move">
								<button type="button" className="btn btn-sm" disabled={index === 0} onClick={() => move(index, index - 1)}>
									{copy.overview.moveLeft}
								</button>
								<button type="button" className="btn btn-sm" disabled={index === shown.length - 1} onClick={() => move(index, index + 1)}>
									{copy.overview.moveRight}
								</button>
							</div>
						)}
					</article>
				);
			})}
		</div>
	);
}

function ChartFor({ row }: { row: OverviewRow }) {
	const { api, period, copy, locale } = useBoard();
	const [load] = useLoad(`series:${row.metric.id}:${period.view}:${period.date}`, () => api.series(row.metric.id, period.view, period.date));
	if (load.kind !== "ready") return <p className="mb-muted">{load.kind === "loading" ? copy.loading : copy.loadFailed}</p>;
	const s = row.metric.settings;
	const target = s.target !== "" && row.period === s.period ? Number(s.target) : null;
	const format = (v: number) => new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(v);
	return (
		<MetricsChart
			series={load.data}
			view={period.view}
			aggregate={s.aggregate}
			target={target !== null && Number.isFinite(target) ? target : null}
			label={copy.overview.chartAlt(s.name)}
			thisLabel={copy.overview.thisPeriod}
			previousLabel={copy.overview.previousPeriod}
			empty={copy.overview.noChart}
			format={format}
			unit={s.unit}
			locale={locale}
		/>
	);
}

function Attention({ alerts, rows, sources }: { alerts: readonly Alert[]; rows: readonly OverviewRow[]; sources: readonly Source[] }) {
	const { copy, board } = useBoard();
	const metricName = (id: number) => rows.find((r) => r.metric.id === id)?.metric.settings.name ?? copy.alerts.unknownMetric;
	const srcName = (id: number) => sourceName(sources, id) || copy.alerts.unknownSource;
	const conflicts = rows.filter((r) => r.conflict);
	if (alerts.length === 0 && conflicts.length === 0) return <p className="mb-muted">{copy.overview.nothing}</p>;
	return (
		<ul className="mb-alerts">
			{alerts.map((a) => {
				const [mark, text, action, tab] =
					a.kind === "silence"
						? (["●", copy.alerts.silence(srcName(a.sourceId)), copy.alerts.openSource, "sources"] as const)
						: a.kind === "template_error"
							? (["!", copy.alerts.template(srcName(a.sourceId)), copy.alerts.openPoints, "points"] as const)
							: (["▲", copy.alerts.swing(metricName(a.metricId)), copy.alerts.openPoints, "points"] as const);
				return (
					<li key={a.id} className={`mb-alert ${a.kind}`}>
						<span aria-hidden="true">{mark}</span>
						<div>
							<b>{text}</b>
							<button type="button" className="mb-link" onClick={() => navigate(metricsPaths.board(board.id, tab))}>
								{action}
							</button>
						</div>
					</li>
				);
			})}
			{conflicts.map((r) => (
				<li key={`c${r.metric.id}`} className="mb-alert conflict">
					<span aria-hidden="true">⇄</span>
					<div>
						<b>{copy.alerts.conflict(r.metric.settings.name)}</b>
						<button type="button" className="mb-link" onClick={() => navigate(metricsPaths.board(board.id, "metrics"))}>
							{copy.alerts.openMetrics}
						</button>
					</div>
				</li>
			))}
		</ul>
	);
}
