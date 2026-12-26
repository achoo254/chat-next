// The Explorer's tree: one row per entry with its icon, git's mark (U, A, M,
// R…) and a dimmed style for what git ignores, links marked (and those
// pointing outside the workspace), a "load more" row after a long folder.
// A single row takes Tab (roving tabindex); the keys of tree-model.ts move
// and open; a click on a folder opens or closes it, on a file previews it.
// Where files can be changed, a row also has its actions: a button, a right
// click or the menu key, F2 to rename and Delete to delete. Where entries can
// go into other folders, a row can be dragged, or cut and pasted with the keys.
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { MachineIcon } from "../../machine-icons.tsx";
import { gitMark } from "../git-marks.ts";
import { MAC } from "../mac.ts";
import { PanelIcon } from "../panel-icons.tsx";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { MenuPlace } from "./entry-menu.tsx";
import { EntryIcon } from "./file-icon.tsx";
import { treeKey, type Row } from "./tree-model.ts";
import type { EntryRow } from "./use-entry-actions.tsx";

export interface RowActions {
	readonly menu: (row: EntryRow, place: MenuPlace) => void;
	readonly rename: (row: EntryRow) => void;
	readonly remove: (row: EntryRow) => void;
	/** Undefined where entries stay in their folder. */
	readonly move: RowMoves | undefined;
}

export interface RowMoves {
	/** The row a drag or a cut is about to take elsewhere. */
	readonly leaving: string | null;
	readonly drag: (row: EntryRow, event: DragEvent) => void;
	readonly cut: (row: EntryRow) => void;
	/** Esc; false when nothing was cut. */
	readonly uncut: () => boolean;
	readonly paste: (row: Row) => void;
}

interface TreeViewProps {
	rows: readonly Row[];
	expanded: ReadonlySet<string>;
	/** The file the preview shows; null when none. */
	selected: string | null;
	label: string;
	/** Files with unsaved edits here. */
	unsaved: ReadonlySet<string>;
	/** The folder what is dragged over the tree would go to; null when nothing is. */
	dropDir: string | null;
	/** What can be done to an entry; undefined on a machine that takes no changes. */
	actions: RowActions | undefined;
	/** The row the keyboard or a click is on. */
	onFocusRow: (row: Row) => void;
	onExpand: (path: string) => void;
	onCollapse: (path: string) => void;
	onOpen: (path: string) => void;
	onMore: (dir: string) => void;
	onRetry: (dir: string) => void;
	errorText: (err: unknown) => string;
}

export function TreeView({ rows, expanded, selected, label, unsaved, dropDir, actions, onFocusRow, onExpand, onCollapse, onOpen, onMore, onRetry, errorText }: TreeViewProps) {
	const p = usePanelCopy();
	const [focus, setFocus] = useState(0);
	const tree = useRef<HTMLDivElement>(null);
	const at = Math.min(focus, Math.max(0, rows.length - 1));
	// The keyboard moved the focus: follow it with the browser's focus.
	useEffect(() => {
		const root = tree.current;
		if (root === null || !root.contains(document.activeElement)) return;
		root.querySelector<HTMLElement>(`[data-row="${at}"]`)?.focus();
	}, [at]);
	const moveTo = (index: number) => {
		setFocus(index);
		const row = rows[index];
		if (row !== undefined) onFocusRow(row);
	};
	/** The row's own actions by key; true when it had one. */
	const rowKey = (row: Row | undefined, event: KeyboardEvent<HTMLElement>): boolean => {
		const move = actions?.move;
		if (move !== undefined && row !== undefined) {
			const mod = (MAC ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey;
			if (mod && event.key.toLowerCase() === "x" && row.kind === "entry") return move.cut(row), true;
			if (mod && event.key.toLowerCase() === "v") return move.paste(row), true;
			if (event.key === "Escape") return move.uncut();
		}
		if (actions === undefined || row?.kind !== "entry") return false;
		if (event.key === "F2") actions.rename(row);
		else if (event.key === "Delete" || (event.key === "Backspace" && event.metaKey)) actions.remove(row);
		else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
			const box = event.currentTarget.getBoundingClientRect();
			actions.menu(row, { x: box.left + box.width / 3, y: box.bottom, opener: event.currentTarget });
		} else return false;
		return true;
	};
	const contextMenu = (row: Row, index: number, event: MouseEvent<HTMLElement>) => {
		if (actions === undefined || row.kind !== "entry") return;
		event.preventDefault();
		moveTo(index);
		actions.menu(row, { x: event.clientX, y: event.clientY, opener: event.currentTarget });
	};
	const act = (index: number, key: string, event: KeyboardEvent<HTMLElement>) => {
		// The row's button has its own keys.
		if (event.target !== event.currentTarget) return;
		if (rowKey(rows[index], event)) return event.preventDefault();
		const action = treeKey(rows, index, key, expanded);
		if (action === null) return;
		event.preventDefault();
		switch (action.kind) {
			case "focus":
				return moveTo(action.index);
			case "expand":
				return onExpand(action.path);
			case "collapse":
				return onCollapse(action.path);
			case "open":
				return onOpen(action.path);
			case "more":
				return onMore(action.dir);
		}
	};
	const click = (row: Row, index: number) => {
		moveTo(index);
		if (row.kind === "more") return onMore(row.parent);
		if (row.kind === "error") return onRetry(row.parent);
		if (row.kind !== "entry") return;
		if (!row.entry.dir) return onOpen(row.path);
		if (expanded.has(row.path)) onCollapse(row.path);
		else onExpand(row.path);
	};
	return (
		<div className="ws-tree" role="tree" aria-label={label} ref={tree}>
			{rows.map((row, index) => {
				const indent = { paddingInlineStart: `calc(var(--space-2) + ${row.depth} * 14px)` };
				const common = {
					"data-row": index,
					tabIndex: index === at ? 0 : -1,
					onKeyDown: (event: KeyboardEvent<HTMLElement>) => act(index, event.key, event),
					onClick: () => click(row, index),
					onContextMenu: (event: MouseEvent<HTMLElement>) => contextMenu(row, index, event),
					style: indent,
				};
				if (row.kind === "entry") {
					const { entry } = row;
					const mark = gitMark(entry.git, p.explorer.git);
					const open = entry.dir && expanded.has(row.path);
					const drag = { draggable: actions?.move !== undefined, onDragStart: (event: DragEvent) => actions?.move?.drag(row, event) };
					const cls = ["ws-row", entry.ignored ? "ignored" : "", selected === row.path ? "selected" : "", dropDir !== null && dropDir === row.path ? "drop" : "", actions?.move?.leaving === row.path ? "leaving" : "", mark === null ? "" : `ws-git-${mark.tone}`].filter(Boolean).join(" ");
					return (
						<div key={row.path} role="treeitem" aria-level={row.depth + 1} aria-expanded={entry.dir ? open : undefined} aria-selected={selected === row.path} className={cls} title={row.path} {...common} {...drag}>
							<span className="ws-chev" aria-hidden="true">
								{entry.dir && <MachineIcon name={open ? "chevron-down" : "chevron-right"} small />}
							</span>
							<EntryIcon entry={entry} open={open} />
							<span className="ws-name">{entry.name}</span>
							{entry.symlink && (
								<span className="ws-badge" title={entry.outside ? p.explorer.outside : p.explorer.symlink}>
									<PanelIcon name="link" small />
									<span className="sr-only">{entry.outside ? p.explorer.outside : p.explorer.symlink}</span>
								</span>
							)}
							{unsaved.has(row.path) && (
								<span className="ws-unsaved" title={p.files.unsaved}>
									<span className="sr-only">{p.files.unsaved}</span>
								</span>
							)}
							{actions !== undefined && (
								<button
									type="button"
									className="ws-row-more"
									tabIndex={-1}
									aria-label={p.files.actions(entry.name)}
									title={p.files.actions(entry.name)}
									aria-haspopup="menu"
									onClick={(event) => {
										event.stopPropagation();
										moveTo(index);
										const box = event.currentTarget.getBoundingClientRect();
										actions.menu(row, { x: box.right - 200, y: box.bottom + 2, opener: event.currentTarget.closest<HTMLElement>("[data-row]") });
									}}
								>
									<PanelIcon name="more" small />
								</button>
							)}
							{entry.ignored && <span className="sr-only">{p.explorer.ignored}</span>}
							{mark !== null && (
								<span className="ws-mark" title={mark.label}>
									<span aria-hidden="true">{mark.letter}</span>
									<span className="sr-only">{mark.label}</span>
								</span>
							)}
						</div>
					);
				}
				if (row.kind === "more") {
					return (
						<div key={row.path} role="treeitem" aria-level={row.depth + 1} aria-selected={false} className="ws-row ws-more" {...common}>
							<span className="ws-chev" aria-hidden="true" />
							{p.explorer.loadMore(row.shown, row.total)}
						</div>
					);
				}
				const text = row.kind === "loading" ? p.loading : row.kind === "empty" ? p.explorer.empty : `${errorText(row.error)} · ${p.retry}`;
				return (
					<div key={row.path} role="treeitem" aria-level={row.depth + 1} aria-selected={false} aria-busy={row.kind === "loading"} className={`ws-row ws-note ${row.kind}`} {...common}>
						<span className="ws-chev" aria-hidden="true" />
						{text}
					</div>
				);
			})}
		</div>
	);
}
