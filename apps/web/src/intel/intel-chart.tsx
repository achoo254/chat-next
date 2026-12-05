// The news per day of «Tình báo» as stacked bars, drawn as SVG on the app's
// tokens like the line chart of «Kinh doanh» (no chart library): news about
// the user at the bottom, trends on top. Each bar names its day and counts
// (a tooltip on pointing, read by screen readers), and the legend names both.
import type { IntelDay } from "./intel-dashboard-model.ts";

const BOX = { width: 600, height: 200, left: 32, bottom: 22, top: 8, right: 8 };
/** Every how many days the axis names one. */
const LABEL_EVERY = 5;

/** A round top for the scale: 1, 2, 5, 10, 20, 50… at least `max`. */
function scaleTop(max: number): number {
	if (max <= 0) return 1;
	const power = 10 ** Math.floor(Math.log10(max));
	const step = [1, 2, 5, 10].find((m) => m * power >= max) ?? 10;
	return step * power;
}

export function IntelChart({
	days,
	label,
	ownLabel,
	trendLabel,
	barLabel,
}: {
	readonly days: readonly IntelDay[];
	readonly label: string;
	readonly ownLabel: string;
	readonly trendLabel: string;
	readonly barLabel: (day: string, own: number, trend: number) => string;
}) {
	const top = scaleTop(Math.max(0, ...days.map((d) => d.own + d.trend)));
	const plotHeight = BOX.height - BOX.bottom - BOX.top;
	const slot = (BOX.width - BOX.left - BOX.right) / Math.max(1, days.length);
	const barWidth = Math.max(2, slot * 0.7);
	const y = (value: number) => BOX.top + plotHeight - (value / top) * plotHeight;
	const ticks = [0, top / 2, top];
	return (
		<figure className="mb-chart intel-chart">
			<svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} width="100%" role="img" aria-label={label}>
				<g className="mb-chart-grid">
					{ticks.map((t) => (
						<line key={t} x1={BOX.left} y1={y(t)} x2={BOX.width - BOX.right} y2={y(t)} />
					))}
				</g>
				<g className="mb-chart-labels">
					{ticks.map((t) => (
						<text key={t} x={BOX.left - 6} y={y(t) + 3} textAnchor="end">
							{Number.isInteger(t) ? t : t.toFixed(1)}
						</text>
					))}
					{days.map((d, i) =>
						i % LABEL_EVERY === (days.length - 1) % LABEL_EVERY ? (
							<text key={d.label} x={BOX.left + slot * i + slot / 2} y={BOX.height - 6} textAnchor="middle">
								{d.label}
							</text>
						) : null,
					)}
				</g>
				{days.map((d, i) => {
					const x = BOX.left + slot * i + (slot - barWidth) / 2;
					return (
						<g key={d.label} className="intel-bar">
							<title>{barLabel(d.label, d.own, d.trend)}</title>
							{/* An invisible full-height target so empty days still show their tooltip. */}
							<rect className="intel-bar-hit" x={BOX.left + slot * i} y={BOX.top} width={slot} height={plotHeight} />
							{d.own > 0 && <rect className="intel-bar-own" x={x} y={y(d.own)} width={barWidth} height={y(0) - y(d.own)} />}
							{d.trend > 0 && <rect className="intel-bar-trend" x={x} y={y(d.own + d.trend)} width={barWidth} height={y(d.own) - y(d.own + d.trend)} />}
						</g>
					);
				})}
			</svg>
			<figcaption className="mb-chart-legend">
				<span className="intel-key own" aria-hidden="true" />
				{ownLabel}
				<span className="intel-key trend" aria-hidden="true" />
				{trendLabel}
			</figcaption>
		</figure>
	);
}
