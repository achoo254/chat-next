// The overview's line chart, drawn as SVG on the app's tokens (no chart
// library): the metric through this period against the period before, with
// the target as a dashed line. Its numbers also read as a table for screen
// readers (the figure's caption names both lines). Pointing at the chart (or
// touching it) shows the nearest value of each line with its day and unit.
import { useState, type PointerEvent } from "react";
import type { Aggregate, Series, ViewPeriod } from "./metrics-api.ts";
import { type ChartPoint, chartGeometry, cumulative, dayAfter, formatValue, nearestPoint, periodLength } from "./metrics-model.ts";

const BOX = { width: 600, height: 200, left: 44, bottom: 22 };

export function MetricsChart({
	series,
	view,
	aggregate,
	target,
	label,
	thisLabel,
	previousLabel,
	empty,
	format,
	unit,
	locale,
}: {
	readonly series: Series;
	readonly view: ViewPeriod;
	readonly aggregate: Aggregate;
	readonly target: number | null;
	readonly label: string;
	readonly thisLabel: string;
	readonly previousLabel: string;
	readonly empty: string;
	readonly format: (value: number) => string;
	/** The metric's unit, shown with each value in the readout. */
	readonly unit: string;
	readonly locale: string;
}) {
	const [hoverX, setHoverX] = useState<number | null>(null);
	const current = cumulative(series.current, series.periodStart, aggregate);
	const previous = cumulative(series.previous, series.previousStart, aggregate);
	if (current.length === 0 && previous.length === 0) return <p className="mb-muted">{empty}</p>;
	const days = Math.max(periodLength(series.periodStart, view), periodLength(series.previousStart, view));
	const g = chartGeometry(current, previous, days, target, BOX);

	const point = (e: PointerEvent<SVGSVGElement>) => {
		const r = e.currentTarget.getBoundingClientRect();
		if (r.width > 0) setHoverX(((e.clientX - r.left) / r.width) * BOX.width);
	};
	const cur = hoverX === null ? null : nearestPoint(g.currentPoints, hoverX);
	const prev = hoverX === null ? null : nearestPoint(g.previousPoints, hoverX);
	// The readout follows the point nearer the pointer, so it sits by what it describes.
	const anchor = cur !== null && (prev === null || hoverX === null || Math.abs(cur.cx - hoverX) <= Math.abs(prev.cx - hoverX)) ? cur : prev;
	const dayText = (start: string, p: ChartPoint) => {
		const d = dayAfter(start, p.day);
		if (d === null) return "";
		return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(d.year, d.month - 1, d.day)));
	};

	return (
		<figure className="mb-chart">
			<svg
				viewBox={`0 0 ${BOX.width} ${BOX.height}`}
				width="100%"
				role="img"
				aria-label={label}
				onPointerMove={point}
				onPointerDown={point}
				onPointerLeave={() => setHoverX(null)}
			>
				<g className="mb-chart-grid">
					{g.ticks.map((t) => (
						<line key={t.value} x1={BOX.left} y1={t.y} x2={BOX.width - 8} y2={t.y} />
					))}
				</g>
				<g className="mb-chart-labels">
					{g.ticks.map((t) => (
						<text key={t.value} x={BOX.left - 6} y={t.y + 3} textAnchor="end">
							{format(t.value)}
						</text>
					))}
				</g>
				{g.target !== null && <line className="mb-chart-target" x1={BOX.left} y1={g.target} x2={BOX.width - 8} y2={g.target} />}
				{g.previous !== "" && <polyline className="mb-chart-prev" points={g.previous} />}
				{/* A period with one value has no line to draw: its point shows. */}
				{g.previousPoints.length === 1 && g.previousPoints[0] !== undefined && (
					<circle className="mb-chart-prev-dot" cx={g.previousPoints[0].cx} cy={g.previousPoints[0].cy} r={3} />
				)}
				{g.current !== "" && <polyline className="mb-chart-line" points={g.current} />}
				{g.last !== null && <circle className="mb-chart-dot" cx={g.last.x} cy={g.last.y} r={4} />}
				{anchor !== null && <line className="mb-chart-cursor" x1={anchor.cx} y1={8} x2={anchor.cx} y2={BOX.height - BOX.bottom} />}
				{prev !== null && <circle className="mb-chart-prev-dot" cx={prev.cx} cy={prev.cy} r={4} />}
				{cur !== null && <circle className="mb-chart-dot mb-chart-hover" cx={cur.cx} cy={cur.cy} r={5} />}
			</svg>
			{anchor !== null && (
				<div
					className="mb-chart-tip"
					role="status"
					style={{
						left: `${Math.min(85, Math.max(15, (anchor.cx / BOX.width) * 100))}%`,
						top: `${(anchor.cy / BOX.height) * 100}%`,
					}}
				>
					{cur !== null && (
						<div>
							<span className="mb-key line" aria-hidden="true" />
							{dayText(series.periodStart, cur)}: <strong>{formatValue(String(cur.value), unit, locale)}</strong>
						</div>
					)}
					{prev !== null && (
						<div>
							<span className="mb-key prev" aria-hidden="true" />
							{dayText(series.previousStart, prev)}: <strong>{formatValue(String(prev.value), unit, locale)}</strong>
						</div>
					)}
				</div>
			)}
			<figcaption className="mb-chart-legend">
				<span className="mb-key line" aria-hidden="true" />
				{thisLabel}
				<span className="mb-key prev" aria-hidden="true" />
				{previousLabel}
			</figcaption>
		</figure>
	);
}
