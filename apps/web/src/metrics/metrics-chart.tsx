// The overview's line chart, drawn as SVG on the app's tokens (no chart
// library): the metric through this period against the period before, with
// the target as a dashed line. Its numbers also read as a table for screen
// readers (the figure's caption names both lines).
import type { Aggregate, Series, ViewPeriod } from "./metrics-api.ts";
import { chartGeometry, cumulative, periodLength } from "./metrics-model.ts";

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
}) {
	const current = cumulative(series.current, series.periodStart, aggregate);
	const previous = cumulative(series.previous, series.previousStart, aggregate);
	if (current.length === 0 && previous.length === 0) return <p className="mb-muted">{empty}</p>;
	const days = Math.max(periodLength(series.periodStart, view), periodLength(series.previousStart, view));
	const g = chartGeometry(current, previous, days, target, BOX);
	return (
		<figure className="mb-chart">
			<svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} width="100%" role="img" aria-label={label}>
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
				{previous.length === 1 && g.previous !== "" && <circle className="mb-chart-prev-dot" cx={Number(g.previous.split(",")[0])} cy={Number(g.previous.split(",")[1])} r={3} />}
				{g.current !== "" && <polyline className="mb-chart-line" points={g.current} />}
				{g.last !== null && <circle className="mb-chart-dot" cx={g.last.x} cy={g.last.y} r={4} />}
			</svg>
			<figcaption className="mb-chart-legend">
				<span className="mb-key line" aria-hidden="true" />
				{thisLabel}
				<span className="mb-key prev" aria-hidden="true" />
				{previousLabel}
			</figcaption>
		</figure>
	);
}
