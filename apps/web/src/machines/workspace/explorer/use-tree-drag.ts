// Dragging over the Explorer's tree: files of this device to upload, or an
// entry of the tree to put into another folder. What is under the pointer
// names the folder: a folder's row its own, any other row the folder that
// holds it, the empty space the workspace's. A closed folder held under the
// pointer opens. An entry never goes where it is already, nor a folder into
// itself; there the pointer says no and nothing is marked.
import { useEffect, useRef, useState, type DragEvent } from "react";
import { isUnder, parentOf, type Row } from "./tree-model.ts";
import type { EntryRow } from "./use-entry-actions.tsx";

/** Marks a drag of the tree's own entry: other parts of the page take only "Files". */
const ENTRY_TYPE = "application/x-workspace-entry";
/** How long a closed folder is held under the pointer before it opens. */
const OPEN_AFTER_MS = 700;

/** The folder `row` stands for: its own, or the one that holds it. */
export function folderOf(row: Row | undefined): string {
	if (row === undefined) return "";
	return row.kind === "entry" && row.entry.dir && !row.entry.outside ? row.path : row.parent;
}

/** `path` can be put into folder `dir`. */
export function canMoveTo(path: string, dir: string): boolean {
	return parentOf(path) !== dir && !isUnder(dir, path);
}

interface TreeDragOptions {
	rows: readonly Row[];
	expanded: ReadonlySet<string>;
	canUpload: boolean;
	canMove: boolean;
	onExpand: (dir: string) => void;
	onFiles: (dir: string, items: DataTransferItemList) => void;
	onMove: (path: string, dir: string) => void;
}

export interface TreeDrag {
	/** Where a drop now would go, and which entry it would move (null: files to upload). */
	readonly over: { readonly dir: string; readonly path: string | null } | null;
	/** The entry being dragged. */
	readonly dragged: string | null;
	readonly start: (row: EntryRow, event: DragEvent) => void;
	readonly handlers: Record<"onDragOver" | "onDragLeave" | "onDrop" | "onDragEnd", (event: DragEvent) => void>;
}

export function useTreeDrag({ rows, expanded, canUpload, canMove, onExpand, onFiles, onMove }: TreeDragOptions): TreeDrag {
	const [over, setOver] = useState<TreeDrag["over"]>(null);
	const [dragged, setDragged] = useState<string | null>(null);
	const opening = useRef<{ dir: string; timer: ReturnType<typeof setTimeout> } | null>(null);
	const stopOpening = () => {
		if (opening.current !== null) clearTimeout(opening.current.timer);
		opening.current = null;
	};
	useEffect(() => stopOpening, []);
	const aim = (next: TreeDrag["over"]) => {
		setOver((now) => (now?.dir === next?.dir && now?.path === next?.path ? now : next));
		const closed = next !== null && next.dir !== "" && !expanded.has(next.dir) ? next.dir : null;
		if (closed === (opening.current?.dir ?? null)) return;
		stopOpening();
		if (closed !== null) opening.current = { dir: closed, timer: setTimeout(() => onExpand(closed), OPEN_AFTER_MS) };
	};
	/** What a drop here would do; null when it would do nothing. */
	const targetOf = (event: DragEvent): TreeDrag["over"] => {
		const at = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-row]")?.dataset.row : undefined;
		const dir = folderOf(at === undefined ? undefined : rows[Number(at)]);
		const { types } = event.dataTransfer;
		if (types.includes("Files")) return canUpload ? { dir, path: null } : null;
		if (!canMove || dragged === null || !types.includes(ENTRY_TYPE)) return null;
		return canMoveTo(dragged, dir) ? { dir, path: dragged } : null;
	};
	const end = () => {
		aim(null);
		setDragged(null);
	};
	return {
		over,
		dragged,
		start: (row, event) => {
			event.dataTransfer.setData(ENTRY_TYPE, row.path);
			event.dataTransfer.effectAllowed = "move";
			setDragged(row.path);
		},
		handlers: {
			onDragOver: (event) => {
				const target = targetOf(event);
				aim(target);
				if (target === null) return;
				event.preventDefault();
				event.stopPropagation();
				event.dataTransfer.dropEffect = target.path === null ? "copy" : "move";
			},
			onDragLeave: (event) => {
				if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) aim(null);
			},
			onDrop: (event) => {
				const target = targetOf(event);
				end();
				if (target === null) return;
				event.preventDefault();
				event.stopPropagation();
				if (target.path === null) onFiles(target.dir, event.dataTransfer.items);
				else onMove(target.path, target.dir);
			},
			onDragEnd: end,
		},
	};
}
