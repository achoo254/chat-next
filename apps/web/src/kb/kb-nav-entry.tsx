// The Knowledge entry of the folder rail and of the phone's top bar. Both
// load it lazily just after the first screen, so the chat's startup bundle
// (test/perf/budgets.ts) holds none of Knowledge: the gate that asks the
// server, the icon and the link come with this chunk. Until it loads, and
// whenever the server does not serve Knowledge to this user, nothing shows.
import type { Transport } from "@connectrpc/connect";
import { Link, paths } from "../router.tsx";
import { useKbAccess } from "./kb-gate.ts";
import { KbIcon } from "./kb-icon.tsx";

export interface KbNavEntryProps {
	readonly transport: Transport;
	readonly userId: number;
	/** The Knowledge pages are open. */
	readonly current: boolean;
	readonly label: string;
	/** The folder rail (icon and label); otherwise the top bar (icon only). */
	readonly rail: boolean;
}

export default function KbNavEntry({ transport, userId, current, label, rail }: KbNavEntryProps) {
	const access = useKbAccess(transport, userId);
	if (!access.visible) return null;
	if (rail) {
		return (
			<Link to={paths.kb()} className="folder" current={current}>
				<KbIcon />
				{label}
			</Link>
		);
	}
	return (
		<Link to={paths.kb()} className="icon-btn" current={current} aria-label={label}>
			<KbIcon />
		</Link>
	);
}
