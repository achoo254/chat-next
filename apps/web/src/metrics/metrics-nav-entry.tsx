// The «Kinh doanh» entry of the folder rail and of the phone's top bar,
// loaded lazily just after the first screen like Knowledge's. Until it
// loads, and whenever the server does not serve metric boards to this user,
// nothing shows.
import type { Transport } from "@connectrpc/connect";
import { Link, paths } from "../router.tsx";
import { useMetricsVisible } from "./metrics-gate.ts";
import { MetricsIcon } from "./metrics-icon.tsx";

export interface MetricsNavEntryProps {
	readonly transport: Transport;
	readonly userId: number;
	readonly current: boolean;
	readonly label: string;
	/** The folder rail (icon and label); otherwise the top bar (icon only). */
	readonly rail: boolean;
}

export default function MetricsNavEntry({ transport, userId, current, label, rail }: MetricsNavEntryProps) {
	const visible = useMetricsVisible(transport, userId);
	if (!visible) return null;
	if (rail) {
		return (
			<Link to={paths.metrics()} className="folder" current={current}>
				<MetricsIcon />
				{label}
			</Link>
		);
	}
	return (
		<Link to={paths.metrics()} className="icon-btn" current={current} aria-label={label}>
			<MetricsIcon />
		</Link>
	);
}
