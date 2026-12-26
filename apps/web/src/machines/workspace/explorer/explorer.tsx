// The Explorer tab: the workspace's name with a new file, a new folder and
// uploading (into the folder the keyboard or the last click is in), collapse
// all, refresh and a menu (hidden files, git-ignored files), "Names | Contents",
// the "Find files" box, then the tree or what the search found. Secret files
// never show: the machine leaves them out even with hidden files on. Files
// dropped on the tree go to the folder under the pointer.
import { useCallback, useEffect, useState, useSyncExternalStore, type DragEvent } from "react";
import type { WsChanged } from "@achoo254/chat-proto/remote/remote";
import { usePopover } from "../../use-popover.ts";
import { draftsOf, isDirty } from "../drafts.ts";
import { PanelIcon, type PanelIconName } from "../panel-icons.tsx";
import { TransferList } from "../transfer-list.tsx";
import { transfersOf } from "../transfers.ts";
import { usePanelCopy } from "../use-panel-copy.ts";
import type { WsLink } from "../ws-client.ts";
import { EntryMenu, type MenuPlace } from "./entry-menu.tsx";
import { FindResults } from "./find-results.tsx";
import { TreeView } from "./tree-view.tsx";
import { visibleRows } from "./tree-model.ts";
import { useEntryActions, type EntryRow } from "./use-entry-actions.tsx";
import { useFind, type ContentOptions, type FindMode } from "./use-find.ts";
import { useTree } from "./use-tree.ts";

interface ExplorerProps {
	link: WsLink;
	workspaceId: string;
	name: string;
	online: boolean;
	/** The machine looks at git every 10 s instead of watching files (WsChanged.polling). */
	polling: boolean;
	selected: string | null;
	/** The machine takes changes to files (tunelo 3.109.0+). */
	writable: boolean;
	onOpen: (path: string, how?: { line?: number; edit?: boolean }) => void;
	/** An entry has another path, or none any more. */
	onMoved: (from: string, to: string | null) => void;
	/** Registers the tree's handler of WsChanged; returns the unregister. */
	subscribe: (listener: (change: WsChanged) => void) => () => void;
	errorText: (err: unknown) => string;
}

export function Explorer({ link, workspaceId, name, online, polling, selected, writable, onOpen, onMoved, subscribe, errorText }: ExplorerProps) {
	const p = usePanelCopy();
	const e = p.explorer;
	const [showHidden, setShowHidden] = useState(false);
	const [hideIgnored, setHideIgnored] = useState(false);
	const tree = useTree(link, workspaceId, online, { showHidden, hideIgnored });
	useEffect(() => subscribe(tree.onChange), [subscribe, tree.onChange]);
	const [mode, setMode] = useState<FindMode>("names");
	const [query, setQuery] = useState("");
	const [options, setOptions] = useState<ContentOptions>({ caseSensitive: false, wholeWord: false, regex: false });
	const found = useFind(link, workspaceId, mode, query, options);
	const { open: menuOpen, setOpen: setMenuOpen, ref: menuRef } = usePopover();
	const rows = visibleRows(tree.dirs, tree.expanded);
	const searching = query.trim() !== "";
	/** The folder the header's buttons work in: the focused row's. */
	const [place, setPlace] = useState("");
	const [menu, setMenu] = useState<{ row: EntryRow; place: MenuPlace } | null>(null);
	const closeMenu = useCallback(() => setMenu(null), []);
	const [dropDir, setDropDir] = useState<string | null>(null);
	const [skippedFolders, setSkippedFolders] = useState(false);
	const { subscribe: subscribeDrafts, get: getDrafts } = draftsOf(link, workspaceId).all;
	const drafts = useSyncExternalStore(subscribeDrafts, getDrafts);
	const unsaved = new Set([...drafts].filter(([, draft]) => isDirty(draft)).map(([path]) => path));
	const actions = useEntryActions({
		link,
		workspaceId,
		name,
		tree,
		onOpen,
		onMoved: (from, to) => {
			setPlace("");
			onMoved(from, to);
		},
		onHiddenMade: () => setShowHidden(true),
		errorText,
	});
	const canWrite = writable && online;
	const act = (icon: PanelIconName, label: string, run: () => void) => {
		const full = place === "" ? label : p.files.inFolder(label, place);
		return (
			<button type="button" className="icon-btn ws-act" aria-label={full} title={full} disabled={!online} onClick={run}>
				<PanelIcon name={icon} small />
			</button>
		);
	};
	/** The folder under the pointer: the row's own, or the one that holds it. */
	const folderAt = (target: EventTarget): string => {
		const at = target instanceof Element ? target.closest<HTMLElement>("[data-row]")?.dataset.row : undefined;
		const row = at === undefined ? undefined : rows[Number(at)];
		if (row === undefined) return "";
		return row.kind === "entry" && row.entry.dir && !row.entry.outside ? row.path : row.parent;
	};
	const dragging = (event: DragEvent) => canWrite && event.dataTransfer.types.includes("Files");
	const drop = (event: DragEvent) => {
		if (!dragging(event)) return;
		event.preventDefault();
		event.stopPropagation();
		setDropDir(null);
		const items = [...event.dataTransfer.items].filter((item) => item.kind === "file");
		const files = items.filter((item) => item.webkitGetAsEntry?.()?.isDirectory !== true).flatMap((item) => item.getAsFile() ?? []);
		setSkippedFolders(files.length < items.length);
		actions.upload(folderAt(event.target), files);
	};
	const flag = (key: keyof ContentOptions, icon: PanelIconName, label: string) => (
		<button type="button" className="ws-flag" aria-pressed={options[key]} aria-label={label} title={label} onClick={() => setOptions((o) => ({ ...o, [key]: !o[key] }))}>
			<PanelIcon name={icon} small />
		</button>
	);
	return (
		<section className="ws-view" aria-label={p.tabs.explorer}>
			<header className="ws-view-head">
				<h2 className="ws-view-title" title={name}>
					{name}
				</h2>
				{writable && (
					<>
						{act("file-plus", p.files.newFile, () => actions.create(place, false))}
						{act("folder-plus", p.files.newFolder, () => actions.create(place, true))}
						{act("upload", p.files.upload, () => actions.pickFiles(place))}
					</>
				)}
				<button type="button" className="icon-btn ws-act" aria-label={e.collapseAll} title={e.collapseAll} onClick={tree.collapseAll}>
					<PanelIcon name="collapse" small />
				</button>
				<button type="button" className="icon-btn ws-act" aria-label={e.refresh} title={e.refresh} disabled={!online} onClick={tree.refresh}>
					<PanelIcon name="refresh" small />
				</button>
				<div className="mx-model" ref={menuRef}>
					<button type="button" className="icon-btn ws-act" aria-label={e.more} title={e.more} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
						<PanelIcon name="more" small />
					</button>
					{menuOpen && (
						<div className="mx-menu ws-menu" role="menu" aria-label={e.more}>
							<button type="button" role="menuitemcheckbox" aria-checked={showHidden} onClick={() => setShowHidden((v) => !v)}>
								<span className="ws-check">{showHidden && <PanelIcon name="check" small />}</span>
								{e.showHidden}
							</button>
							<button type="button" role="menuitemcheckbox" aria-checked={hideIgnored} onClick={() => setHideIgnored((v) => !v)}>
								<span className="ws-check">{hideIgnored && <PanelIcon name="check" small />}</span>
								{e.hideIgnored}
							</button>
							<p className="mx-menu-note">{e.showHiddenNote}</p>
							{!writable && <p className="mx-menu-note">{p.files.needsUpdate}</p>}
						</div>
					)}
				</div>
			</header>
			<div className="ws-find">
				<div className="mx-view-switch ws-seg" role="group" aria-label={e.mode}>
					{(["names", "contents"] as const).map((m) => (
						<button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
							{m === "names" ? e.names : e.contents}
						</button>
					))}
				</div>
				<div className="ws-search">
					<PanelIcon name="search" small />
					<input
						type="search"
						value={query}
						placeholder={mode === "names" ? e.findNames : e.findContents}
						aria-label={mode === "names" ? e.findNames : e.findContents}
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && query !== "") {
								event.preventDefault();
								setQuery("");
							}
						}}
						autoComplete="off"
						spellCheck={false}
						maxLength={2048}
					/>
					{mode === "contents" && (
						<span className="ws-flags">
							{flag("caseSensitive", "case-sensitive", e.caseSensitive)}
							{flag("wholeWord", "whole-word", e.wholeWord)}
							{flag("regex", "regex", e.regex)}
						</span>
					)}
				</div>
			</div>
			<div
				className={dropDir === "" ? "ws-scroll drop" : "ws-scroll"}
				onDragOver={(event) => {
					if (!dragging(event)) return;
					event.preventDefault();
					event.stopPropagation();
					event.dataTransfer.dropEffect = "copy";
					setDropDir(folderAt(event.target));
				}}
				onDragLeave={(event) => {
					if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDropDir(null);
				}}
				onDrop={drop}
			>
				{searching ? (
					<FindResults
						result={found}
						mark={mode === "contents" && !options.regex ? query.trim() : ""}
						caseSensitive={options.caseSensitive}
						selected={selected}
						onOpen={(path, line) => onOpen(path, line === undefined ? {} : { line })}
						errorText={errorText}
					/>
				) : (
					<TreeView
						rows={rows}
						expanded={tree.expanded}
						selected={selected}
						label={e.tree}
						unsaved={unsaved}
						dropDir={dropDir}
						actions={canWrite ? { menu: (row, at) => setMenu({ row, place: at }), rename: actions.rename, remove: actions.remove } : undefined}
						onFocusRow={(row) => setPlace(row.kind === "entry" && row.entry.dir && !row.entry.outside ? row.path : row.parent)}
						onExpand={tree.expand}
						onCollapse={tree.collapse}
						onOpen={(path) => onOpen(path)}
						onMore={tree.loadMore}
						onRetry={(dir) => (dir === "" ? tree.refresh() : tree.expand(dir))}
						errorText={errorText}
					/>
				)}
			</div>
			{dropDir !== null && (
				<p className="ws-foot ws-drop-note" role="status">
					{p.files.drop(dropDir === "" ? name : dropDir)}
				</p>
			)}
			{skippedFolders && (
				<p className="ws-foot note" role="alert">
					{p.files.noFolders}
				</p>
			)}
			<TransferList transfers={transfersOf(link, workspaceId)} errorText={errorText} />
			{menu !== null && <EntryMenu name={menu.row.entry.name} place={menu.place} items={actions.menuOf(menu.row)} onClose={closeMenu} />}
			{actions.element}
			{polling && <p className="ws-foot note">{e.polling}</p>}
		</section>
	);
}
