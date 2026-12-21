// The machine's terminals, compact like Orca's dock: tabs on top, each split
// into panes side by side or stacked (each pane with its own close button),
// the path pill ("Trực tiếp 12 ms" / "Qua relay 85 ms") in the same row. Two
// scopes: a session opened in terminal mode (/ai/:machine/s/:id/terminal),
// whose first pane is its AI's own CLI and whose other panes are shells in
// its folder; and the machine's plain shells (/ai/:machine/terminal, where
// ?new=<folder> opens one more). Closing the AI's pane only detaches: the
// AI keeps running on the machine until "Kết thúc"; closing a shell's last
// pane hangs it up. Sessions live on the machine; the open tabs and splits
// of each scope come back on the next visit (IndexedDB, best effort). One
// terminal link per machine carries every pane. On a touch screen the dock covers the visible part of
// the screen above the phone keyboard (visualViewport), typing goes through
// an input that handles Vietnamese input methods, and a key bar adds Esc,
// Tab, Ctrl, Alt and the arrows. This module and xterm load only when a
// terminal opens.
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type ClipboardEvent, type ReactNode } from "react";
import { ErrorCode, ErrorReason, type TermSessionInfo, type ThreadSummary } from "@achoo254/chat-proto/remote/remote";
import { useI18n } from "../i18n/i18n.tsx";
import type { MachinesCopy } from "../machines/copy-vi.ts";
import { LOCAL_REF } from "../machines/link/link-hub.ts";
import { RemoteError, type MachineLink } from "../machines/link/machine-link.ts";
import { errorText, useHub, useLink } from "../machines/use-machines.ts";
import { useMachinesCopy } from "../machines/use-machines-copy.ts";
import type { WorkStatus } from "../machines/project-tree.ts";
import { aiTabTitle } from "../machines/status-glyph.tsx";
import { Icon } from "../components/screen-icons.tsx";
import { Link, navigate, paths } from "../router.tsx";
import { openAiTerminal, OPEN_COLS, OPEN_ROWS } from "./ai-terminal-open.ts";
import { ImeInput } from "./ime-input.tsx";
import { latencyProbe } from "./latency-probe.ts";
import { AGENT_TERMINAL_IMAGES, versionAtLeast } from "../machines/agent-version.ts";
import { copyWithContext, useAdvisorScope } from "../advisor/advisor-context.tsx";
import { limitsOf, type Limits } from "../machines/attachments.ts";
import { formatBytes } from "../messaging/media/media-format.ts";
import { DropZone, useFileDrop } from "../machines/attachment-tray.tsx";
import { useDictation } from "./dictation.ts";
import { ImageTooLarge, imageIntoMachine, pastedFiles, pathInput } from "./terminal-image.ts";
import { FolderUnsupported, folderEntryNames, locateOnMachine } from "./terminal-folder.ts";
import { KeySheet } from "./key-sheet.tsx";
import { loadPrefs, rowOf, savePrefs, type KeyPrefs } from "./key-prefs.ts";
import { afterKey, keySequence, LiveInput, MobileKeyBar, NO_MODIFIERS, tapLatch, withModifiers, type BarKey, type Modifier, type Modifiers } from "./mobile-key-bar.tsx";
import { useViewportFit } from "../machines/viewport-fit.ts";
import { StatusPill } from "./status-pill.tsx";
import type { TerminalLink } from "./terminal-link.ts";
import { terminalLinkFor } from "./terminal-links.ts";
import {
	activeTab,
	addBrowserTab,
	addTab,
	aiPane,
	closePane,
	closeSession,
	markAiClosed,
	cycleFocus,
	cycleTab,
	EMPTY_LAYOUT,
	focusPane,
	isSplitPane,
	panesOf,
	pruneForScope,
	selectTab,
	sessionScope,
	sessionsOf,
	sharedLayouts,
	setPaneSession,
	setRatio,
	splitPane,
	type DockLayout,
	type LayoutStore,
	type PaneNode,
} from "./terminal-layout.ts";
import { TerminalSplits } from "./terminal-splits.tsx";
import { shortcutOf, TerminalTabs, type DockAction } from "./terminal-tabs.tsx";
import { TerminalView, type PaneHandle } from "./terminal-view.tsx";
import { FONT_SIZE_DEFAULT, FONT_SIZE_TOUCH, fontKeyOf, fontSize, setFontSize } from "./terminal-font.ts";
import { endedOnPurpose, endOnPurpose, forgetEnded } from "./ended-sessions.ts";
import { TerminalLoading } from "./terminal-loading.tsx";
import { modePath, openSessionIn } from "../machines/session-mode.tsx";
import { useAgentProjects } from "../machines/agent-projects-store.ts";
import { adoptStarted } from "../machines/project-actions.ts";
import { machineErrorText, needsProjectTrust } from "../machines/machine-errors.ts";
import { agentChoices, browserAvailability, type AgentChoice, type BrowserAvailability } from "./new-tab-actions.ts";
import { BrowserPane } from "../machines/browser/browser-pane.tsx";
import { closeBrowserTab } from "../machines/browser/takeover-card.tsx";
import { TabSheet } from "./tab-sheet.tsx";
import "./terminal.css";

const SAVE_DELAY_MS = 300;
const encoder = new TextEncoder();

const defaultStore = sharedLayouts;

/** How often a phone in front asks the machine which terminals it runs. */
const RELIST_MS = 30_000;

function isTouch(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

function isMac(): boolean {
	return /Mac|iPhone|iPad/.test(navigator.userAgent);
}

/** Why a terminal could not open, in the user's language (a refusal names the terminal, not the AI). */
/** How long a pane's reopen button stays off after a failure that may pass by itself. */
const REOPEN_RETRY_MS = 5000;

/** A reopen failure that may pass in seconds (the link, the terminal process starting, another process of the AI exiting). */
function isTransient(err: unknown): boolean {
	if (!(err instanceof RemoteError)) return true;
	return err.reason === ErrorReason.TERMINAL_UNAVAILABLE || err.reason === ErrorReason.SESSION_OPEN_ELSEWHERE || err.reason === ErrorReason.AI_START_FAILED;
}

function openErrorText(t: MachinesCopy, err: unknown): string {
	if (err instanceof RemoteError && err.reason === ErrorReason.ACCESS_DENIED) return t.terminal.failed.refused;
	// The session's AI: another process of it on the machine has the session open (a window of the owner's own).
	if (err instanceof RemoteError && err.reason === ErrorReason.SESSION_OPEN_ELSEWHERE) return t.terminal.failed.openElsewhere;
	return errorText(t, err, "");
}

// --- the page ----------------------------------------------------------------------------

/** The session a dock shows in terminal mode: its AI's CLI, and shells in its folder. */
export interface DockThread {
	readonly id: string;
	readonly dir: string;
	/** Back to the chat view (phones, where the dock covers the session header). */
	readonly chat: string;
	/** A turn runs in chat: the machine refuses the AI's terminal until it ends. */
	readonly running?: boolean | undefined;
	/** The AI already runs in a terminal of the machine (shown here or not). */
	readonly inTerminal?: boolean | undefined;
	/** The session's state as the AI Agent column shows it (threadStatus), for the mark of its AI's tab. */
	readonly status?: WorkStatus | undefined;
	/** The session's AI: its id (for its running mark) and its name (for the mark's label). */
	readonly provider?: string | undefined;
	readonly aiName?: string | undefined;
}

/**
 * The lazily loaded entry: the machine's link and terminal link from the hub.
 * `thread`: a session in terminal mode; otherwise the machine's plain shells,
 * opening one more in `openShellIn` ("" for the home folder) when set.
 */
/**
 * The layout with the machine's shell `session` in front: the tab that shows it, else a new tab for it; null when the
 * machine no longer runs it as a shell (it ended meanwhile, or it is an AI's session, which opens in its own thread).
 */
function showInLayout(layout: DockLayout, session: number, listed: readonly TermSessionInfo[]): DockLayout | null {
	const pane = layout.tabs.flatMap((x) => panesOf(x.root)).find((p) => p.session === session);
	if (pane !== undefined) return focusPane(layout, pane.id);
	return listed.some((s) => s.session === session && s.threadId === "" && !s.exited) ? addTab(layout, session, false) : null;
}

/** The layout with tab `id` in front; as it is when it has no such tab (closed meanwhile). */
function withTab(layout: DockLayout, id: string): DockLayout {
	return selectTab(layout, layout.tabs.findIndex((x) => x.id === id));
}

/** What Claude Code prints when `--resume` names a session it has no transcript of. */
const LOST_SESSION = /No conversation found with session ID/;

export default function TerminalScreen({
	machine,
	thread,
	openShellIn,
	showSession,
	showTab,
	onTabShown,
}: {
	machine: string;
	thread?: DockThread | undefined;
	openShellIn?: string | undefined;
	showSession?: number | undefined;
	showTab?: string | undefined;
	onTabShown?: (() => void) | undefined;
}) {
	const hub = useHub();
	const [link, state] = useLink(hub, machine);
	const terminal = terminalLinkFor(hub, machine);
	const imageLimits = thread !== undefined && versionAtLeast(state.info?.agentVersion ?? "", AGENT_TERMINAL_IMAGES) ? limitsOf(state.info?.attachments) : null;
	const machinePage = machine === LOCAL_REF ? paths.machines() : paths.machine(machine);
	const [projects] = useAgentProjects();
	const agents: DockAgents = {
		choices: agentChoices(state.info),
		browser: browserAvailability(state.info),
		// Filed under its folder's project, as the tree's quick start does (a machine the directory does not know yet: left as it is).
		onStarted: (started) => {
			const entry = hub.entry(machine);
			if (entry !== null) adoptStarted(projects, { id: entry.id, link, state }, started).catch(() => undefined);
		},
	};
	return (
		<TerminalDock
			machine={machine}
			link={link}
			online={state.status.kind === "open"}
			terminal={terminal}
			back={thread === undefined ? machinePage : undefined}
			thread={thread}
			imageLimits={imageLimits}
			agents={agents}
			openShellIn={openShellIn}
			showSession={showSession}
			showTab={showTab}
			onTabShown={onTabShown}
			// The request is done: the address goes back to the plain terminal page.
			onShellOpened={() => navigate(paths.machineTerminal(machine), { replace: true })}
		/>
	);
}

export interface TerminalDockProps {
	machine: string;
	/** The machine's main link (opening, listing and closing sessions). */
	link: MachineLink;
	online: boolean;
	terminal: TerminalLink;
	/** The back button's target; none in a session (its header has one), except on phones. */
	back?: string | undefined;
	thread?: DockThread | undefined;
	openShellIn?: string | undefined;
	/** One of the machine's sessions to show in a tab ("Mở" on the machine's page). */
	showSession?: number | undefined;
	onShellOpened?: () => void;
	/** One of the session's tabs to bring to the front (a tab row of the AI Agent column), by its id. */
	showTab?: string | undefined;
	/** The tab asked by showTab is in front (or no longer exists): the address can drop it. */
	onTabShown?: (() => void) | undefined;
	store?: LayoutStore;
	touch?: boolean;
	/** What the machine takes, when it saves an image for the session's terminal (tunelo 2.7.1+). */
	imageLimits?: Limits | null;
	/** The AIs the "+" menu starts new sessions of; none: its "Agent AI" group is left out. */
	agents?: DockAgents | undefined;
}

/** What the dock needs to start a new AI session from its "+" menu. */
export interface DockAgents {
	readonly choices: readonly AgentChoice[];
	/** The machine's browser as a tab: its row of the "+" menu; none: no row. */
	readonly browser?: BrowserAvailability | undefined;
	/** A session just started from the menu, before the page moves to it. */
	onStarted?(thread: ThreadSummary): void;
}

export function TerminalDock({
	machine,
	link,
	online,
	terminal,
	back,
	thread,
	openShellIn,
	showSession,
	onShellOpened,
	showTab,
	onTabShown,
	store = defaultStore(),
	touch = isTouch(),
	imageLimits = null,
	agents,
}: TerminalDockProps) {
	const t = useMachinesCopy();
	const tt = t.terminal;
	const status = useSyncExternalStore(terminal.subscribe, terminal.status);
	const [layout, setLayout] = useState<DockLayout>(EMPTY_LAYOUT);
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	/** The session's folder is gone from the machine: its AI cannot open there, so it is not "still running". */
	const [folderGone, setFolderGone] = useState(false);
	/** The AI's terminal waits for the chat's turn to end, then opens by itself. */
	const [waitingTurn, setWaitingTurn] = useState(false);
	const [titles, setTitles] = useState<ReadonlyMap<number, string>>(() => new Map());
	const [ended, setEnded] = useState<ReadonlyMap<number, number>>(() => new Map());
	const [listed, setListed] = useState<readonly TermSessionInfo[]>([]);
	/** A newer terminal process waits on the machine (its list says so): a line says where to see and update it. */
	const [updateWaits, setUpdateWaits] = useState(false);
	const [mods, setMods] = useState<Modifiers>(NO_MODIFIERS);
	// The phone key row as this device keeps it, and its "more" sheet.
	const [keyPrefs, setKeyPrefs] = useState<KeyPrefs>(loadPrefs);
	const [sheet, setSheet] = useState(false);
	const changeKeyPrefs = (next: KeyPrefs) => {
		setKeyPrefs(next);
		savePrefs(next);
	};
	const { locale } = useI18n();
	const [caret, setCaret] = useState<ReturnType<PaneHandle["caret"]>>(null);
	const [probe] = useState(() => latencyProbe());
	const [mac] = useState(isMac);
	const handles = useRef(new Map<string, PaneHandle>());
	/** AI panes whose session the machine's AI no longer has: opening it again would fail the same way. */
	const [lost, setLost] = useState<ReadonlySet<number>>(() => new Set());
	/** AI panes whose terminal ended as chat took the session back (a turn runs in chat after it): they say so, not "exited". */
	const [moved, setMoved] = useState<ReadonlySet<number>>(() => new Set());
	/** AI panes that cannot be opened again, with why: the button is off and the reason shows in its place. */
	const [blocked, setBlocked] = useState<ReadonlyMap<number, string>>(() => new Map());
	/** The timers that turn a pane's button on again after a failure that may pass. */
	const retryTimers = useRef(new Set<number>());
	useEffect(() => {
		const timers = retryTimers.current;
		return () => {
			for (const id of timers) window.clearTimeout(id);
			timers.clear();
		};
	}, []);
	const ime = useRef<HTMLTextAreaElement>(null);
	const root = useRef<HTMLDivElement>(null);
	const autoOpened = useRef(false);
	// A copy in the machine's terminal names the machine (a session's terminal adds its own context around it).
	useAdvisorScope(root, { screen: "terminal", machine });
	const shellOpening = useRef(false);
	/** Each scope keeps its own tabs. */
	const scope = thread === undefined ? machine : sessionScope(machine, thread.id);
	const threadId = thread?.id;
	/** Shells start in the session's folder, or the home folder. */
	const shellDir = thread?.dir ?? "";
	/** A turn runs in chat and the AI is in no terminal yet: the machine would refuse to open it. */
	const turnBusy = thread?.running === true && thread.inTerminal !== true;

	useEffect(() => {
		terminal.start();
		return () => terminal.release();
	}, [terminal]);

	// "Mở" on the machine's page names a session to show: read once, when the machine's list first comes in (the page
	// mounts the dock afresh for each such visit), then the address goes back to the plain terminal page.
	const showAtStart = useRef(showSession);
	const afterShow = useEffectEvent(() => onShellOpened?.());
	// A tab row of the AI Agent column names the tab to show: on load, and again while the dock shows.
	const tabAtStart = useRef(showTab);
	const afterTab = useEffectEvent(() => onTabShown?.());

	// The stored layout, without the sessions the machine no longer has.
	useEffect(() => {
		if (!online || ready) return;
		let live = true;
		void (async () => {
			const stored = await store.load(scope);
			let list: readonly TermSessionInfo[] | null = null;
			try {
				const frame = await link.request({ case: "termListRequest", value: {} });
				if (frame.body.case === "termListResult") {
					list = frame.body.value.sessions;
					setUpdateWaits(frame.body.value.update !== undefined);
				}
			} catch (err) {
				if (live) setNotice(openErrorText(t, err));
			}
			if (!live) return;
			// Without the machine's list the stored layout stays as it is (a session that is gone says so when attached).
			setListed(list ?? []);
			const pruned = list === null ? (stored ?? EMPTY_LAYOUT) : pruneForScope(stored ?? EMPTY_LAYOUT, list, threadId);
			const wanted = showAtStart.current;
			const shown = wanted === undefined ? pruned : showInLayout(pruned, wanted, list ?? []);
			const tabbed = tabAtStart.current === undefined ? (shown ?? pruned) : withTab(shown ?? pruned, tabAtStart.current);
			setLayout(tabbed);
			if (shown === null) setNotice(t.terminal.gone);
			setReady(true);
			if (showAtStart.current !== undefined) afterShow();
			if (tabAtStart.current !== undefined) afterTab();
		})();
		return () => {
			live = false;
		};
	}, [online, ready, scope, threadId, link, store, t]);

	useEffect(() => {
		if (!ready) return;
		const timer = window.setTimeout(() => void store.save(scope, layout), SAVE_DELAY_MS);
		return () => window.clearTimeout(timer);
	}, [ready, layout, scope, store]);

	/** A shell in `cwd`, or (`ai`) the session's AI: the machine picks what runs for it, this page names only the session. */
	const openSession = async (cwd = shellDir, ai = false, onFail?: (why: string, kind: "busy" | "later" | "never") => void): Promise<number | null> => {
		setBusy(true);
		setNotice("");
		setFolderGone(false);
		try {
			if (ai && threadId !== undefined) return await openAiTerminal(link, threadId);
			const frame = await link.request({ case: "termOpen", value: { cols: OPEN_COLS, rows: OPEN_ROWS, cwd } });
			if (frame.body.case !== "termOpened") throw new Error("the machine did not open a terminal");
			return frame.body.value.session;
		} catch (err) {
			// A turn still running in chat is not an error: the terminal opens once it ends.
			if (ai && err instanceof RemoteError && err.reason === ErrorReason.THREAD_RUNNING) {
				setWaitingTurn(true);
				onFail?.(tt.waitTurn, "busy");
				return null;
			}
			const why = openErrorText(t, err);
			setNotice(why);
			onFail?.(why, isTransient(err) ? "later" : "never");
			setFolderGone(err instanceof RemoteError && err.reason === ErrorReason.FOLDER_NOT_FOUND);
			return null;
		} finally {
			setBusy(false);
		}
	};

	const closeSessionOnMachine = (session: number) => {
		link.request({ case: "termClose", value: { session } }).catch(() => undefined);
	};

	/** Closes panes; a shell no pane shows any more is hung up on the machine, the AI's session only detaches. */
	const closePanes = (ids: readonly string[]) => {
		let next = layout;
		const before = sessionsOf(layout);
		const ai = new Set(layout.tabs.flatMap((x) => panesOf(x.root).filter((p) => p.ai === true).map((p) => p.session)));
		for (const id of ids) next = closePane(next, id);
		next = markAiClosed(layout, next, ids);
		const after = sessionsOf(next);
		setLayout(next);
		for (const session of before) if (!after.has(session) && !ai.has(session)) closeSessionOnMachine(session);
		// The last browser tab closed: the machine closes its browser, so it does not run on unseen.
		const browserIn = (l: typeof layout) => l.tabs.some((x) => panesOf(x.root).some((p) => p.browser === true));
		if (browserIn(layout) && !browserIn(next)) closeBrowserTab(link);
	};

	/**
	 * The session's AI in a tab of its own (the one already running, if any), shown; `behind`: opened (when
	 * not yet) without taking the front from the tab shown now (one picked in the AI Agent column).
	 */
	const showAi = async (behind = false): Promise<void> => {
		const shown = aiPane(layout);
		if (shown !== null) {
			if (!behind) setLayout((l) => focusPane(l, shown.id));
			return;
		}
		const session = await openSession(shellDir, true);
		if (session === null) return;
		setWaitingTurn(false);
		setLayout((l) => {
			if (aiPane(l) !== null) return l;
			const added = addTab(l, session, true);
			return behind && l.active !== "" ? { ...added, active: l.active } : added;
		});
	};

	const run = async (action: DockAction): Promise<void> => {
		const tab = activeTab(layout);
		switch (action.kind) {
			case "new-tab": {
				const session = await openSession();
				if (session !== null) setLayout((l) => addTab(l, session));
				return;
			}
			case "new-browser":
				setLayout((l) => addBrowserTab(l));
				return;
			case "split": {
				if (tab === null) return run({ kind: "new-tab" });
				const pane = tab.focus;
				const session = await openSession();
				if (session !== null) setLayout((l) => splitPane(l, pane, action.dir, session));
				return;
			}
			case "close-pane":
				if (tab !== null) closePanes([tab.focus]);
				return;
			case "tab":
				setLayout((l) => cycleTab(l, action.delta));
				return;
			case "tab-index":
				setLayout((l) => selectTab(l, action.index));
				return;
			case "pane":
				setLayout((l) => cycleFocus(l, action.delta));
				return;
		}
	};

	/** A new AI session from the "+" menu is on its way: one at a time, apart from the terminals' `busy`. */
	const startingAgentRef = useRef(false);
	const [startingAgent, setStartingAgent] = useState(false);
	/**
	 * A new session of the AI `provider` from the "+" menu, in this session's folder, opened in terminal
	 * mode: the same request as the project tree's quick start. The machine's own dock has no folder (its
	 * home needs a consent this menu has no dialog for), so its AI rows are greyed and never get here.
	 */
	const startAgent = async (provider: string): Promise<void> => {
		if (agents === undefined || thread === undefined || startingAgentRef.current) return;
		startingAgentRef.current = true;
		setStartingAgent(true);
		setNotice("");
		try {
			const frame = await link.request({
				case: "threadCreate",
				value: { provider, model: "", dir: thread.dir, text: "", consent: { sensitive: false, projectSettings: false, trustProject: false }, permissionMode: "" },
			});
			const started = frame.body.case === "threadCreated" ? frame.body.value.thread : undefined;
			if (started === undefined) throw new Error("the machine did not start a session");
			agents.onStarted?.(started);
			navigate(modePath(machine, started.id, "terminal"));
		} catch (err) {
			// A folder to confirm first (sensitive, or a project whose own settings need trust) has its dialog
			// in the new-session flow, not here: say where to go. Anything else as the machine said it.
			const ai = agents.choices.find((c) => c.id === provider)?.name ?? provider;
			setNotice((err instanceof RemoteError && err.code === ErrorCode.NEEDS_CONSENT) || needsProjectTrust(err) ? tt.agentNeedsConsent : machineErrorText(t, err, ai));
		} finally {
			startingAgentRef.current = false;
			setStartingAgent(false);
		}
	};

	// A session opens with its AI (after the chat's turn, when one runs); a machine with no terminal open here starts with one shell.
	const openFirst = useEffectEvent(() => {
		if (threadId !== undefined) {
			if (turnBusy) setWaitingTurn(true);
			// A tab picked in the AI Agent column stays in front.
			// The AI's tab the user closed stays closed while other tabs remain; with none left the dock opens it again.
			else if (layout.aiClosed === true && layout.tabs.length > 0) return;
			else void showAi(tabAtStart.current !== undefined && layout.tabs.some((x) => x.id === tabAtStart.current));
		} else if (openShellIn === undefined && showAtStart.current === undefined && layout.tabs.length === 0) void run({ kind: "new-tab" });
	});
	useEffect(() => {
		if (!ready || autoOpened.current) return;
		autoOpened.current = true;
		openFirst();
	}, [ready]);

	// The chat's turn ended: the AI's terminal that waited for it opens now, once, even beside open shells
	// (showAi adds no second AI tab). A turn that ends while the machine is offline opens it when it is back.
	// It opens only after the page saw the turn run, so a refusal it could not foresee never retries in a loop.
	const sawTurn = useRef(false);
	const openAfterTurn = useEffectEvent(() => {
		if (turnBusy) {
			sawTurn.current = true;
			return;
		}
		if (!sawTurn.current || !ready || !online || !waitingTurn || busy) return;
		sawTurn.current = false;
		void showAi();
	});
	useEffect(() => {
		openAfterTurn();
	}, [turnBusy, online, ready]);

	// "Terminal mới" from a menu: one more shell in that folder.
	const openShell = useEffectEvent(async (cwd: string) => {
		shellOpening.current = true;
		const session = await openSession(cwd);
		shellOpening.current = false;
		if (session !== null) setLayout((l) => addTab(l, session));
		onShellOpened?.();
	});
	useEffect(() => {
		if (!ready || openShellIn === undefined || shellOpening.current) return;
		void openShell(openShellIn);
	}, [ready, openShellIn]);

	// A shell picked while the dock already shows (a shell row of the AI Agent column): its pane, else a new tab for it.
	// The one asked at start is the load's; the address then drops ?open, so picking the same shell again counts too.
	const [picked, setPicked] = useState(showSession);
	/** Counts the picks shown this way, so the request is done once per pick. */
	const [picks, setPicks] = useState(0);
	if (showSession !== picked) {
		setPicked(showSession);
		if (ready && showSession !== undefined) {
			const session = showSession;
			setLayout((l) => {
				const pane = l.tabs.flatMap((x) => panesOf(x.root)).find((p) => p.session === session);
				return pane !== undefined ? focusPane(l, pane.id) : addTab(l, session);
			});
			setPicks((n) => n + 1);
		}
	}
	const shownPicked = useEffectEvent(() => onShellOpened?.());
	useEffect(() => {
		if (picks > 0) shownPicked();
	}, [picks]);

	// A tab picked in the AI Agent column while the dock already shows: brought to the front, then the address drops it.
	const [pickedTab, setPickedTab] = useState(showTab);
	const [tabPicks, setTabPicks] = useState(0);
	if (showTab !== pickedTab) {
		setPickedTab(showTab);
		if (ready && showTab !== undefined) {
			const id = showTab;
			setLayout((l) => withTab(l, id));
			setTabPicks((n) => n + 1);
		}
	}
	const shownTab = useEffectEvent(() => onTabShown?.());
	useEffect(() => {
		if (tabPicks > 0) shownTab();
	}, [tabPicks]);

	// The text size of every terminal (this browser keeps it); the default follows the screen.
	const fallbackSize = touch ? FONT_SIZE_TOUCH : FONT_SIZE_DEFAULT;
	const [textSize, setTextSize] = useState(() => fontSize(fallbackSize));
	const changeSize = (change: "bigger" | "smaller" | "reset") =>
		setTextSize(setFontSize(change === "reset" ? null : textSize + (change === "bigger" ? 1 : -1), fallbackSize));

	// Shortcuts anywhere in the dock (xterm lets them through, see onShortcut below). Ctrl/⌘ + − 0 size the
	// terminal's text instead of zooming the page, only while the keyboard is in the dock.
	const onKey = useEffectEvent((event: KeyboardEvent) => {
		const size = fontKeyOf(event, mac);
		if (size !== null) {
			event.preventDefault();
			changeSize(size);
			return;
		}
		const action = shortcutOf(event);
		if (action === null) return;
		event.preventDefault();
		void run(action);
	});
	useEffect(() => {
		const el = root.current;
		if (el === null) return;
		el.addEventListener("keydown", onKey);
		return () => el.removeEventListener("keydown", onKey);
	}, []);

	// On a touch screen the machine's own terminal page fills what the phone keyboard leaves visible; a
	// session's dock sits in the session view, which does the same for its header and the dock together.
	const keyboard = useViewportFit(root, touch && thread === undefined);
	const [imeOpen, setImeOpen] = useState(false);
	/** The phone's tab sheet is open: the moment it opened (for "today" in its list), else 0. */
	const [tabsOpen, setTabsOpen] = useState(0);

	const view = layout;
	const tab = activeTab(view);
	const focusedPane = tab === null ? null : (panesOf(tab.root).find((p) => p.id === tab.focus) ?? null);
	// What the keys, the key bar and the paste reach is a terminal: the browser pane takes its own input.
	const focused = focusedPane?.browser === true ? null : focusedPane;
	const shown = sessionsOf(layout);
	const titleOf = (session: number, index: number) => titles.get(session) || tt.tabTitle(index + 1);
	// The AI's own tab: its title without the state mark the AI prints, its state from the session (StatusGlyph), as in the AI Agent column.
	const aiTitleOf = (session: number, index: number) => aiTabTitle(titles.get(session) ?? "") || thread?.aiName || tt.tabTitle(index + 1);
	// A session's dock lists the shells and its own AI; the machine's lists the shells.
	const hidden = listed.filter((s) => !shown.has(s.session) && (s.threadId === "" || s.threadId === threadId));
	// A phone's session has no tab bar (its header is the session's, and the keyboard takes the rest). Once there is
	// more to reach than its AI (tabs opened here, or shells and sessions the machine runs, most often opened on a
	// computer) the key row gets a tab key, in thumb reach and still there while typing; it opens the tab sheet.
	const tabBar = !touch || thread === undefined;
	const moreTabs = touch && thread !== undefined && (layout.tabs.length > 1 || hidden.length > 0);
	const tabViews = layout.tabs.map((x, i) => {
		const pane = panesOf(x.root).find((p) => p.id === x.focus);
		if (pane?.browser === true) return { id: x.id, title: tt.browserTab, browser: true };
		if (pane?.ai === true) return { id: x.id, title: aiTitleOf(pane.session, i), ai: true, status: thread?.status, provider: thread?.provider, who: thread?.aiName };
		return { id: x.id, title: pane === undefined ? tt.tabTitle(i + 1) : titleOf(pane.session, i), ai: false };
	});
	const closeTabById = (id: string) => {
		const closing = layout.tabs.find((x) => x.id === id);
		if (closing !== undefined) closePanes(panesOf(closing.root).map((p) => p.id));
	};
	const reopen = (session: number) => setLayout((l) => addTab(l, session, threadId !== undefined && listed.some((s) => s.session === session && s.threadId === threadId)));

	/**
	 * Stops a session no pane shows (the "+" menu, the tab sheet): hung up on the machine, which frees the
	 * memory it holds; an AI's conversation stays and opens again. Gone from the list at once, back on a refusal.
	 */
	const stopListed = (session: number) => {
		endOnPurpose(machine, session);
		setListed((list) => list.filter((s) => s.session !== session));
		// Asked again either way: a list asked before the stop (the menu opening) must not bring the session back.
		link.request({ case: "termClose", value: { session } }).then(relist, () => {
			forgetEnded(machine, session);
			setNotice(tt.manage.failed);
			relist();
		});
	};
	/** The machine's sessions again (a phone that was away, or the "+" menu opening). */
	const relist = () => {
		link.request({ case: "termListRequest", value: {} }).then(
			(frame) => {
				if (frame.body.case === "termListResult") {
					setListed(frame.body.value.sessions);
					setUpdateWaits(frame.body.value.update !== undefined);
				}
			},
			() => undefined,
		);
	};
	// A phone learns what a computer opened meanwhile: when it comes back to the front, and every half minute it is in front.
	useEffect(() => {
		if (!touch || thread === undefined || !ready) return;
		const onVisible = () => {
			if (document.visibilityState === "visible") relist();
		};
		document.addEventListener("visibilitychange", onVisible);
		const timer = window.setInterval(onVisible, RELIST_MS);
		return () => {
			document.removeEventListener("visibilitychange", onVisible);
			window.clearInterval(timer);
		};
		// `relist` only reads the link, which this effect already depends on.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [touch, thread === undefined, ready, link]);

	const send = (text: string) => {
		if (focused === null || text === "") return;
		const out = withModifiers(text, mods);
		setMods(afterKey);
		probe?.key(focused.session);
		handles.current.get(focused.id)?.claimSize();
		terminal.input(focused.session, encoder.encode(out));
	};
	const barKey = (key: BarKey) => {
		const handle = focused === null ? undefined : handles.current.get(focused.id);
		send(keySequence(key, handle?.appCursor() ?? false));
	};
	/** Bytes as they are, to the focused terminal (speech, the sheet's keys and combos). */
	const sendRaw = (text: string) => {
		if (focused === null || text === "") return;
		probe?.key(focused.session);
		handles.current.get(focused.id)?.claimSize();
		terminal.input(focused.session, encoder.encode(text));
	};
	const dictation = useDictation(locale, sendRaw);
	// An image into the session's terminal: sent to the machine, its saved path typed where the AI reads it.
	const [imageProgress, setImageProgress] = useState<number | null>(null);
	const [imageError, setImageError] = useState("");
	/** A file over the machine's size limit: a card over the terminal, since a line of small text goes unseen. */
	const [tooLargeAlert, setTooLargeAlert] = useState("");
	const imageAbort = useRef<AbortController | null>(null);
	/** Files go to the machine one after another; the dock leaving stops the ones not sent yet. */
	const uploads = useRef<Promise<void>>(Promise.resolve());
	const leaving = useRef(false);
	useEffect(() => {
		leaving.current = false;
		return () => {
			leaving.current = true;
			imageAbort.current?.abort();
		};
	}, []);
	/** One file into the session's folder, its path typed into the focused pane; resolves when done or failed. */
	const sendFile = (file: File): Promise<void> => {
		if (thread === undefined || imageLimits === null) return Promise.resolve();
		if (focused === null) {
			setImageError(tt.keys.imageFailed);
			return Promise.resolve();
		}
		const pane = focused;
		const abort = new AbortController();
		imageAbort.current = abort;
		setImageProgress(0);
		return imageIntoMachine(link, thread.id, file, imageLimits, setImageProgress, abort.signal).then(
			(path) => {
				const bracketed = handles.current.get(pane.id)?.bracketedPaste() ?? false;
				terminal.input(pane.session, encoder.encode(pathInput(path, bracketed)));
				setImageProgress(null);
			},
			(err: unknown) => {
				setImageProgress(null);
				if (abort.signal.aborted) return;
				if (err instanceof ImageTooLarge && imageLimits !== null) setTooLargeAlert(t.agent.attach.tooLarge(err.message, formatBytes(imageLimits.fileMaxBytes, locale)));
				else setImageError(tt.keys.imageFailed);
			},
		);
	};
	/** Queues files behind any still going; a new batch clears the last batch's error, a failure in it stays shown. */
	const sendFiles = (files: readonly File[]) => {
		setImageError("");
		setTooLargeAlert("");
		for (const file of files) uploads.current = uploads.current.then(() => (leaving.current ? undefined : sendFile(file)));
	};
	const pickImage = (file: File) => sendFiles([file]);
	/** A folder dropped from this computer: the machine finds where it is, and its path is typed into the focused pane. */
	const typeFolderPath = async (folder: FileSystemDirectoryEntry): Promise<void> => {
		if (focused === null) return setImageError(tt.keys.folderNotFound(folder.name));
		const pane = focused;
		setImageError(tt.keys.folderLooking(folder.name));
		try {
			const path = await locateOnMachine(link, folder.name, await folderEntryNames(folder));
			if (leaving.current) return;
			if (path === "") return setImageError(tt.keys.folderNotFound(folder.name));
			const bracketed = handles.current.get(pane.id)?.bracketedPaste() ?? false;
			terminal.input(pane.session, encoder.encode(pathInput(path, bracketed)));
			setImageError("");
		} catch (err) {
			if (leaving.current) return;
			setImageError(err instanceof FolderUnsupported ? tt.keys.folderNeedsUpdate : tt.keys.folderNotFound(folder.name));
		}
	};
	/** Folders go after any files still going, one at a time, so their paths are typed in the order dropped. */
	const sendFolders = (folders: readonly FileSystemDirectoryEntry[]) => {
		setImageError("");
		setTooLargeAlert("");
		for (const folder of folders) uploads.current = uploads.current.then(() => (leaving.current ? undefined : typeFolderPath(folder)));
	};
	// Files dragged onto a session's terminal go the same way (the chat's composer is not on screen here). The dock
	// takes every drop over a session, even one it cannot send now, so the browser never opens the file instead.
	const drop = useFileDrop(
		thread !== undefined,
		(files) => {
			if (imageLimits === null) return setImageError(t.agent.attach.needsUpdate);
			if (!online) return setImageError(tt.keys.imageFailed);
			sendFiles(files);
		},
		(folders) => {
			if (!online) return setImageError(tt.keys.folderNotFound(folders[0]?.name ?? ""));
			sendFolders(folders);
		},
	);
	// An image pasted with Ctrl+V / ⌘V goes the same way. xterm stops a paste at its own input, so this listens on the
	// capture phase; a paste of text (or of nothing) is left to xterm.
	const pasteFiles = (event: ClipboardEvent<HTMLElement>) => {
		const files = pastedFiles(event.clipboardData);
		if (files.length === 0 || thread === undefined) return;
		event.preventDefault();
		event.stopPropagation();
		if (imageLimits === null) return setImageError(t.agent.attach.needsUpdate);
		if (!online) return setImageError(tt.keys.imageFailed);
		sendFiles(files);
	};
	// A desktop has no key bar to show how a dropped file is going: the note line says it.
	const fileNote = touch ? "" : imageProgress !== null ? tt.keys.imageSending(Math.round(imageProgress * 100)) : imageError;
	const liveImage = thread !== undefined && imageLimits !== null ? { progress: imageProgress, error: imageError, pick: pickImage } : undefined;
	const toggle = (mod: Modifier, sinceLastTapMs: number) => setMods((m) => ({ ...m, [mod]: tapLatch(m[mod], sinceLastTapMs) }));
	/** Paste from the clipboard into the terminal (the browser may ask first; a refusal pastes nothing). */
	const paste = () => {
		navigator.clipboard?.readText().then(
			(text) => {
				if (focused !== null && text !== "") terminal.input(focused.session, encoder.encode(text));
			},
			() => undefined,
		);
	};
	/** Copy the focused pane's selection to the clipboard (nothing selected: nothing happens). */
	const copy = () => {
		const selected = focused === null ? "" : (handles.current.get(focused.id)?.selection() ?? "");
		if (selected !== "") void copyWithContext(selected, root.current);
	};
	const keyboardUp = imeOpen || keyboard > 0;
	/** The keyboard key and the live input: up when it is down (at the caret), down when it is up. */
	const toggleKeyboard = () => {
		const field = ime.current;
		if (field === null) return;
		if (keyboardUp) {
			field.blur();
			return;
		}
		if (focused !== null) setCaret(handles.current.get(focused.id)?.caret() ?? null);
		field.focus();
	};
	const tapPane = (pane: PaneNode) => {
		setLayout((l) => focusPane(l, pane.id));
		if (!touch) return;
		setCaret(handles.current.get(pane.id)?.caret() ?? null);
		ime.current?.focus();
	};
	/** After its program ended: a new shell in the pane, or the session's AI again. */
	const restart = async (pane: PaneNode) => {
		const block = (why: string) => setBlocked((m) => new Map(m).set(pane.session, why));
		// The AI's pane reopens the AI of its own session or nothing: never a plain shell, never another session.
		if (pane.ai === true && threadId === undefined) {
			block(tt.reopenUnavailable);
			return;
		}
		const session = await openSession(shellDir, pane.ai === true, (why, kind) => {
			if (pane.ai !== true) return;
			if (kind === "busy") {
				setNotice(why);
				return;
			}
			if (kind === "never") {
				block(why);
				return;
			}
			block(tt.reopenLater(why));
			// It may pass: the button is on again in a few seconds, the reason stays until then.
			const timer = window.setTimeout(() => {
				retryTimers.current.delete(timer);
				setBlocked((m) => {
					const next = new Map(m);
					next.delete(pane.session);
					return next;
				});
			}, REOPEN_RETRY_MS);
			retryTimers.current.add(timer);
		});
		if (session === null) return;
		// The machine may hand back the same id (the AI still listed as running there): never close what now shows.
		if (session !== pane.session) closeSessionOnMachine(pane.session);
		setEnded((m) => {
			const next = new Map(m);
			next.delete(session);
			return next;
		});
		setLayout((l) => setPaneSession(l, pane.id, session));
	};

	// Kept once seen (adjusted while rendering): the chat turn ends, the pane still says where the session went.
	if (thread?.running === true && thread.inTerminal !== true) {
		const fresh = layout.tabs
			.flatMap((x) => panesOf(x.root))
			.filter((p) => p.ai === true && ended.has(p.session) && !moved.has(p.session) && !endedOnPurpose(machine, p.session))
			.map((p) => p.session);
		if (fresh.length > 0) setMoved(new Set([...moved, ...fresh]));
	}

	const renderPane = (pane: PaneNode): ReactNode => {
		if (pane.browser === true) {
			return (
				<div className="tx-pane-in tx-pane-browser" data-split={isSplitPane(layout, pane.id) ? "" : undefined}>
					<BrowserPane link={link} online={online} active={tab !== null && panesOf(tab.root).some((p) => p.id === pane.id)} />
				</div>
			);
		}
		const isFocused = focused?.id === pane.id;
		const code = ended.get(pane.session);
		const closeLabel = pane.ai === true ? tt.closePaneAi : tt.closePane;
		// A pane of a split tab closes on its own (a lone pane closes with its tab), from a gutter beside the text.
		const split = isSplitPane(layout, pane.id);
		return (
			<div className="tx-pane-in" data-focused={isFocused ? "" : undefined} data-split={split ? "" : undefined} onPointerUp={() => tapPane(pane)}>
				<TerminalView
					key={pane.session}
					link={terminal}
					session={pane.session}
					focused={isFocused}
					touch={touch}
					label={tt.screenLabel(pane.ai ? aiTabTitle(titles.get(pane.session) ?? "") : (titles.get(pane.session) ?? ""))}
					latestLabel={tt.scrollLatest}
					openingLabel={t.terminal.loading}
					syncingLabel={tt.syncing}
					probe={probe}
					onFocus={() => setLayout((l) => focusPane(l, pane.id))}
					onTitle={(text) => setTitles((m) => new Map(m).set(pane.session, text))}
					onExit={(exit) => {
						if (pane.ai === true && exit !== 0 && LOST_SESSION.test(handles.current.get(pane.id)?.text() ?? "")) setLost((s) => new Set(s).add(pane.session));
						setEnded((m) => new Map(m).set(pane.session, exit));
					}}
					onGone={() => {
						setLayout((l) => closeSession(l, pane.session));
						setNotice(tt.gone);
					}}
					onShortcut={(event) => shortcutOf(event) !== null || fontKeyOf(event, mac) !== null}
					register={(handle) => {
						if (handle === null) handles.current.delete(pane.id);
						else handles.current.set(pane.id, handle);
					}}
				/>
				{code !== undefined && (
					// Above xterm's layers; a tap here is for its buttons, not for focusing the pane.
					<div className="tx-ended" role="status" onPointerUp={(event) => event.stopPropagation()}>
						<span>{blocked.has(pane.session) ? tt.reopenBlocked(blocked.get(pane.session) ?? "") : lost.has(pane.session) ? tt.lostAi : moved.has(pane.session) ? tt.movedToChat : endedOnPurpose(machine, pane.session) ? tt.endedByUser : tt.exited(code)}</span>
						<button type="button" className="btn btn-sm" onClick={() => closePanes([pane.id])}>
							{tt.closePane}
						</button>
						{(lost.has(pane.session) || moved.has(pane.session)) && thread !== undefined ? (
							// Opening it again would print the same error (or take the session back from chat mid-turn): the conversation goes on in chat.
							<button
								type="button"
								className="btn btn-sm btn-primary"
								onClick={() => openSessionIn(machine, thread.id, "chat")}
							>
								{tt.backToChat}
							</button>
						) : (
							<button type="button" className="btn btn-sm btn-primary" disabled={busy || blocked.has(pane.session)} onClick={() => void restart(pane)}>
								{pane.ai === true ? tt.reopenAi : tt.newShell}
							</button>
						)}
					</div>
				)}
				{/* After the terminal, so xterm's layers never cover it. */}
{split && (
<button
	type="button"
	className="tx-pane-x"
	aria-label={closeLabel}
	title={closeLabel}
	// The tap closes the pane; it does not focus it first.
	onPointerUp={(event) => event.stopPropagation()}
	onClick={() => closePanes([pane.id])}
>
	<Icon name="x" small />
</button>
)}
{touch && isFocused && (
	<ImeInput label={tt.typeHere} inputRef={ime} at={caret} onSend={send} appCursor={() => handles.current.get(pane.id)?.appCursor() ?? false} onOpen={setImeOpen} />
)}
			</div>
		);
	};

	const relayNote = status.kind === "open" && status.path === "relay" && status.directIssue !== "";
	// A dock with no pane: the session's folder is gone, its AI runs in a terminal not shown here, a chat
	// turn holds it (opens by itself after), the machine said it is busy though the page sees no turn
	// (starting, switching accounts: try again), or it was never opened in one; the machine's own dock has no terminal yet.
	const emptyText = folderGone
		? tt.folderGone
		: threadId === undefined
			? tt.none
			: thread?.inTerminal === true
				? tt.detached
				: turnBusy
					? tt.waitTurn
					: waitingTurn
						? tt.busyRetry
						: tt.notOpened;
	return (
		<div
			className={touch ? (thread === undefined ? "tx-dock touch" : "tx-dock touch embedded") : "tx-dock"}
			ref={root}
			data-id="terminal-dock"
			data-typing={touch && keyboardUp ? "" : undefined}
			{...drop.handlers}
			onPasteCapture={pasteFiles}
		>
			{drop.dragging && thread !== undefined && <DropZone ai={thread.aiName ?? ""} maxBytes={imageLimits?.fileMaxBytes ?? 0} supported={imageLimits !== null} />}
			{tabBar && (
				<TerminalTabs
					t={tt}
					back={back}
					backLabel={t.back}
					tabs={tabViews}
					active={tab?.id ?? ""}
					hidden={hidden}
					agents={agents?.choices ?? []}
					browser={agents?.browser}
					startingAgent={startingAgent}
					noFolder={thread === undefined}
					busy={busy || !online}
					mac={mac}
					textSize={textSize}
					onTextSize={changeSize}
					// A session shows the pill in its header.
					pill={thread === undefined ? <StatusPill t={tt} status={status} online={online} /> : null}
					onSelect={(id) => setLayout((l) => ({ ...l, active: id }))}
					onClose={closeTabById}
					onAction={(action) => void run(action)}
					onReopen={reopen}
					onStop={stopListed}
					onStartAgent={(provider) => void startAgent(provider)}
					onMenu={relist}
				/>
			)}
			{updateWaits && (
				<p className="tx-note update" role="status" data-id="terminal-update-note">
					{tt.update.dockNote}{" "}
					<Link to={paths.machineInfo(machine)}>{tt.update.dockLink}</Link>
				</p>
			)}
			{(notice !== "" || relayNote) && (
				<p className={notice !== "" ? "tx-note" : "tx-note relay"} role="status">
					{notice !== "" ? notice : status.kind === "open" && status.directIssue === "slower" ? tt.slowerDirect : tt.fellBack}
				</p>
			)}
			{fileNote !== "" && (
				<p className="tx-note" role="status" data-id="terminal-file-note">
					{fileNote}
				</p>
			)}
			<div className="tx-body">
				{tooLargeAlert !== "" && (
					<div className="tx-file-alert" role="alert" data-id="terminal-file-alert">
						<Icon name="alert-triangle" />
						<p>{tooLargeAlert}</p>
						<button type="button" className="btn btn-sm" onClick={() => setTooLargeAlert("")}>
							{t.agent.attach.dismiss}
						</button>
					</div>
				)}
				{view.tabs.map((x) => (
					<div key={x.id} className="tx-tab-body" hidden={x.id !== tab?.id}>
						<TerminalSplits root={x.root} label={() => tt.resize} renderPane={renderPane} onRatio={(id, ratio) => setLayout((l) => setRatio(l, id, ratio))} />
					</div>
				))}
				{!ready && (online ? <TerminalLoading label={t.terminal.loading} /> : <p className="tx-empty">{tt.offline}</p>)}
				{ready && view.tabs.length === 0 && (
					<div className="tx-empty">
						<p role="status">{emptyText}</p>
						{folderGone ? null : threadId !== undefined ? (
							<button type="button" className="btn btn-primary btn-sm" disabled={busy || !online || turnBusy} onClick={() => void showAi()}>
								{thread?.inTerminal === true ? tt.reopenAi : tt.openAi}
							</button>
						) : (
							<button type="button" className="btn btn-primary btn-sm" disabled={busy || !online} onClick={() => void run({ kind: "new-tab" })}>
								{tt.newTab}
							</button>
						)}
					</div>
				)}
				{status.kind === "failed" && (
					<div className="tx-failed" role="alert">
						<p>{tt.failed[status.reason]}</p>
						{status.reason !== "revoked" && (
							<button type="button" className="btn btn-sm" onClick={() => terminal.retry()}>
								{tt.retry}
							</button>
						)}
					</div>
				)}
			</div>
			{/* The key bar while a terminal shows; under it, while the keyboard is down, the live input that brings it up. */}
			{touch && focused !== null && (
				<>
					<MobileKeyBar
						labels={tt.keys}
						mods={mods}
						keyboard={keyboardUp}
						row={rowOf(keyPrefs)}
						custom={keyPrefs.custom}
						{...(moreTabs
							? {
									tabs: {
										count: layout.tabs.length,
										label: tt.tabsOpen(layout.tabs.length),
										more: hidden.length > 0,
										onOpen: () => {
											relist();
											setTabsOpen(Date.now());
										},
									},
								}
							: {})}
						onToggle={toggle}
						onKey={barKey}
						onText={send}
						onPaste={paste}
						onCopy={copy}
						onKeyboard={toggleKeyboard}
						onMore={() => setSheet(true)}
					/>
					{tabsOpen !== 0 && (
						<TabSheet
							t={tt}
							tabs={tabViews}
							active={tab?.id ?? ""}
							busy={busy || !online}
							startingAgent={startingAgent}
							noFolder={thread === undefined}
							agents={agents?.choices ?? []}
							browser={agents?.browser}
							hidden={hidden}
							now={tabsOpen}
							onNewTab={() => void run({ kind: "new-tab" })}
							onNewBrowser={() => void run({ kind: "new-browser" })}
							onStartAgent={(provider) => void startAgent(provider)}
							onReopen={reopen}
							onStop={stopListed}
							onSelect={(id) => setLayout((l) => ({ ...l, active: id }))}
							onClose={closeTabById}
							onDone={() => setTabsOpen(0)}
						/>
					)}
					{!keyboardUp && <LiveInput labels={tt.keys} dictation={dictation} image={liveImage} onKeyboard={toggleKeyboard} />}
					{sheet && (
						<KeySheet
							t={tt.keys}
							prefs={keyPrefs}
							onPrefs={changeKeyPrefs}
							onSend={sendRaw}
							appCursor={() => (focused === null ? false : (handles.current.get(focused.id)?.appCursor() ?? false))}
							onClose={() => setSheet(false)}
						/>
					)}
				</>
			)}
		</div>
	);
}
