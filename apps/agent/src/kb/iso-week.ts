// The ISO week of a moment in Vietnam time (UTC+7), as `2026-W50`: the curator
// labels a week's pass and the op_id of its writes with it.

const DAY_MS = 24 * 3_600_000;
const VN_OFFSET_MS = 7 * 3_600_000;

/** The ISO week, in Vietnam time, holding `ms` (Unix ms). */
export function isoWeek(ms: number): string {
	const d = new Date(ms + VN_OFFSET_MS);
	const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	// The Thursday of the week decides its year.
	const weekday = day.getUTCDay() === 0 ? 7 : day.getUTCDay();
	day.setUTCDate(day.getUTCDate() + 4 - weekday);
	const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
	const week = Math.ceil(((day.getTime() - yearStart) / DAY_MS + 1) / 7);
	return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
