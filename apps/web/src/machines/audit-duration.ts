// How long something lasted, for the consent log: "1 giờ 2 phút", "3 phút 5 giây", "45 giây".
export function durationText(seconds: number, hour: string, minute: string, second: string): string {
	const total = Math.max(0, Math.round(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return m > 0 ? `${h} ${hour} ${m} ${minute}` : `${h} ${hour}`;
	if (m > 0) return s > 0 ? `${m} ${minute} ${s} ${second}` : `${m} ${minute}`;
	return `${s} ${second}`;
}
