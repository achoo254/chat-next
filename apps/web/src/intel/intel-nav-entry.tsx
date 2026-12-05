// The «Tình báo» entry of the folder rail and of the phone's top bar, loaded
// lazily just after the first screen like Knowledge's and Kinh doanh's. It
// shows while Knowledge does (the news lives there, ADR 0040), with a badge
// counting the unread hot items. The news client loads only once the entry
// shows, so this chunk stays as small as the other entries.
import type { Transport } from "@connectrpc/connect";
import { useEffect, useState } from "react";
import { Icon } from "../components/icon.tsx";
import { countLabel } from "../messaging/data/format.ts";
import { Link, paths } from "../router.tsx";
import { useKbAccess } from "../kb/kb-gate.ts";

export interface IntelNavEntryProps {
	readonly transport: Transport;
	readonly userId: number;
	readonly current: boolean;
	readonly label: string;
	/** The badge's spoken text for `n` unread hot items. */
	readonly hotLabel: (n: number) => string;
	/** The folder rail (icon and label); otherwise the top bar (icon only). */
	readonly rail: boolean;
}

/** Unread hot items, asked again whenever `refresh` changes; 0 while hidden or when the count cannot be read. */
function useUnreadHot(transport: Transport, visible: boolean, refresh: boolean): number {
	const [count, setCount] = useState(0);
	useEffect(() => {
		if (!visible) return;
		let live = true;
		import("../kb/kb-intel-api.ts")
			.then(({ kbIntelClient }) => kbIntelClient(transport).unreadHot())
			.then(
				(n) => live && setCount(n),
				// A hint only: offline or an older server shows no badge.
				() => live && setCount(0),
			);
		return () => {
			live = false;
		};
	}, [transport, visible, refresh]);
	return visible ? count : 0;
}

export default function IntelNavEntry({ transport, userId, current, label, hotLabel, rail }: IntelNavEntryProps) {
	const access = useKbAccess(transport, userId);
	const hot = useUnreadHot(transport, access.visible, current);
	if (!access.visible) return null;
	const badge =
		hot > 0 ? (
			<span className="badge" aria-label={hotLabel(hot)}>
				{countLabel(hot)}
			</span>
		) : null;
	if (rail) {
		return (
			<Link to={paths.intel()} className="folder" current={current}>
				<Icon name="alert" />
				{label}
				{badge}
			</Link>
		);
	}
	return (
		<Link to={paths.intel()} className="icon-btn" current={current}>
			<Icon name="alert" />
			<span className="sr-only">{label}</span>
			{badge}
		</Link>
	);
}
