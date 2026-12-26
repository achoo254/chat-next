// An entry's actions, opened by its row's button, a right click, a long
// press or the keyboard: at the pointer on a wide screen, a sheet at the
// bottom on a phone. The arrows move, Esc closes, and the focus goes back
// to the row.
import { useEffect, useLayoutEffect, useRef } from "react";
import { PanelIcon, type PanelIconName } from "../panel-icons.tsx";
import { usePanelCopy } from "../use-panel-copy.ts";

export interface MenuItem {
	readonly icon: PanelIconName;
	readonly label: string;
	readonly run: () => void;
	readonly danger?: boolean;
}

export interface MenuPlace {
	readonly x: number;
	readonly y: number;
	/** What had the focus; it gets it back. */
	readonly opener: HTMLElement | null;
}

/** Space kept between the menu and the window's edge. */
const GAP_PX = 8;

export function EntryMenu({ name, place, items, onClose }: { name: string; place: MenuPlace; items: readonly MenuItem[]; onClose: () => void }) {
	const p = usePanelCopy();
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const menu = ref.current;
		if (menu === null) return;
		const { width, height } = menu.getBoundingClientRect();
		menu.style.setProperty("--ws-x", `${Math.max(GAP_PX, Math.min(place.x, window.innerWidth - width - GAP_PX))}px`);
		menu.style.setProperty("--ws-y", `${Math.max(GAP_PX, Math.min(place.y, window.innerHeight - height - GAP_PX))}px`);
		menu.querySelector("button")?.focus({ preventScroll: true });
	}, [place]);
	useEffect(() => {
		const onDown = (event: PointerEvent) => {
			if (event.target instanceof Node && ref.current?.contains(event.target) !== true) onClose();
		};
		// Captured at the window: the drawer listens for Esc at the document, and would close first.
		const onKey = (event: KeyboardEvent) => {
			const buttons = [...(ref.current?.querySelectorAll("button") ?? [])];
			const at = buttons.findIndex((b) => b === document.activeElement);
			const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
			if (to === undefined && event.key !== "Escape" && event.key !== "Tab") return;
			event.preventDefault();
			event.stopPropagation();
			if (to !== undefined) return buttons.at(to % buttons.length)?.focus();
			onClose();
			place.opener?.focus();
		};
		document.addEventListener("pointerdown", onDown);
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("resize", onClose);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("resize", onClose);
		};
	}, [onClose, place]);
	return (
		<div ref={ref} className="mx-menu ws-menu ws-entry-menu" role="menu" aria-label={p.files.actions(name)} data-id="workspace-entry-menu">
			<p className="ws-entry-menu-name">{name}</p>
			{items.map((item) => (
				<button
					key={item.label}
					type="button"
					role="menuitem"
					className={item.danger === true ? "danger" : undefined}
					onClick={() => {
						// The focus goes back first: a dialog the action opens returns it there.
						onClose();
						place.opener?.focus({ preventScroll: true });
						item.run();
					}}
				>
					<PanelIcon name={item.icon} small />
					{item.label}
				</button>
			))}
		</div>
	);
}
