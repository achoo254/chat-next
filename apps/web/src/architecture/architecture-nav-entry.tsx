// The «Kiến trúc» entry of the folder rail and of the phone's top bar, loaded
// lazily just after the first screen like «Tình báo»'s. It shows while
// Knowledge does (the news lives there, ADR 0042), with a badge counting the
// unread items. The news client loads only once the entry shows, so this
// chunk stays as small as the other entries.
import type { Transport } from "@connectrpc/connect";
import { useEffect, useState } from "react";
import { Icon } from "../components/icon.tsx";
import { countLabel } from "../messaging/data/format.ts";
import { Link, paths } from "../router.tsx";
import { useKbAccess } from "../kb/kb-gate.ts";

export interface ArchitectureNavEntryProps {
	readonly transport: Transport;
	readonly userId: number;
	readonly current: boolean;
	readonly label: string;
	/** The badge's spoken text for `n` unread items. */
	readonly unreadLabel: (n: number) => string;
	/** The folder rail (icon and label); otherwise the top bar (icon only). */
	readonly rail: boolean;
}

/** Unread items, asked again whenever `refresh` changes; 0 while hidden or when the count cannot be read. */
function useUnread(transport: Transport, visible: boolean, refresh: boolean): number {
	const [count, setCount] = useState(0);
	useEffect(() => {
		if (!visible) return;
		let live = true;
		import("../kb/kb-arch-api.ts")
			.then(({ kbArchClient }) => kbArchClient(transport).unread())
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

export default function ArchitectureNavEntry({ transport, userId, current, label, unreadLabel, rail }: ArchitectureNavEntryProps) {
	const access = useKbAccess(transport, userId);
	const unread = useUnread(transport, access.visible, current);
	if (!access.visible) return null;
	const badge =
		unread > 0 ? (
			<span className="badge" aria-label={unreadLabel(unread)}>
				{countLabel(unread)}
			</span>
		) : null;
	if (rail) {
		return (
			<Link to={paths.architecture()} className="folder" current={current}>
				<Icon name="layers" />
				{label}
				{badge}
			</Link>
		);
	}
	return (
		<Link to={paths.architecture()} className="icon-btn" current={current}>
			<Icon name="layers" />
			<span className="sr-only">{label}</span>
			{badge}
		</Link>
	);
}
