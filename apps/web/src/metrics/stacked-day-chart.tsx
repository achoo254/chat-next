// Counts per day as stacked bars, drawn as SVG on the app's tokens like the
// line chart of «Kinh doanh» (no chart library). «Tình báo» and «Kiến trúc»
// draw their news per day with it. The first series sits at the bottom; each
// series takes the colour of its place (metrics.css .mb-stack-s0 to s3). Each
// bar names its day and counts (a tooltip on pointing, read by screen
// readers), and the legend names every series.

export interface StackedDay {
	/** "DD/MM". */
	readonly label: string;
	/** One count per series, in the order of the series. */
	readonly values: readonly number[];
}

const BOX = { width: 600, height: 200, left: 32, bottom: 22, top: 8, right: 8 };
/** Every how many days the axis names one. */
const LABEL_EVERY = 5;
/** Series beyond this many share the last colour. */
const COLOURS = 4;

/** A round top for the scale: 1, 2, 5, 10, 20, 50… at least `max`. */
function scaleTop(max: number): number {
	if (max <= 0) return 1;
	const power = 10 ** Math.floor(Math.log10(max));
	const step = [1, 2, 5, 10].find((m) => m * power >= max) ?? 10;
	return step * power;
}

const total = (values: readonly number[]) => values.reduce((sum, n) => sum + n, 0);
const colour = (index: number) => `s${String(Math.min(index, COLOURS - 1))}`;

export function StackedDayChart({
	days,
	series,
	label,
	barLabel,
}: {
	readonly days: readonly StackedDay[];
	/** The names of the series, bottom first. */
	readonly series: readonly string[];
	readonly label: string;
	readonly barLabel: (day: string, values: readonly number[]) => string;
}) {
	const top = scaleTop(Math.max(0, ...days.map((d) => total(d.values))));
	const plotHeight = BOX.height - BOX.bottom - BOX.top;
	const slot = (BOX.width - BOX.left - BOX.right) / Math.max(1, days.length);
	const barWidth = Math.max(2, slot * 0.7);
	const y = (value: number) => BOX.top + plotHeight - (value / top) * plotHeight;
	const ticks = [0, top / 2, top];
	return (
		<figure className="mb-chart mb-stack-chart">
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
					let below = 0;
					return (
						<g key={d.label} className="mb-stack">
							<title>{barLabel(d.label, d.values)}</title>
							{/* An invisible full-height target so empty days still show their tooltip. */}
							<rect className="mb-stack-hit" x={BOX.left + slot * i} y={BOX.top} width={slot} height={plotHeight} />
							{d.values.map((n, s) => {
								if (n <= 0) return null;
								const from = below;
								below += n;
								return <rect key={series[s] ?? s} className={`mb-stack-bar ${colour(s)}`} x={x} y={y(below)} width={barWidth} height={y(from) - y(below)} />;
							})}
						</g>
					);
				})}
			</svg>
			<figcaption className="mb-chart-legend">
				{series.map((name, s) => (
					<span key={name} className="mb-stack-legend">
						<span className={`mb-stack-key ${colour(s)}`} aria-hidden="true" />
						{name}
					</span>
				))}
			</figcaption>
		</figure>
	);
}
