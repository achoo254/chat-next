// The boards of AI Agent. "Cần bạn" (home): what waits for the user on every
// machine, answerable right on the tile, then what runs and the recent
// sessions. A machine's board: the same for one machine, with its state in
// words, "Phiên mới" (or pairing when this device cannot use it yet) and its
// capacity. The machine board is also the target of a machine push:
// /ai/<id>?session=<thread> opens the thread.
import { useEffect, useState } from "react";
import { create } from "@bufbuild/protobuf";
import { AnswersSchema, PromptState, ThreadState, type Decision, type ThreadSummary } from "@achoo254/chat-proto/remote/remote";
import { Icon } from "../components/screen-icons.tsx";
import { Link, navigate, paths, useSearch } from "../router.tsx";
import { terminalGate } from "./agent-version.ts";
import { aiPaths } from "./ai-paths.ts";
import { BoardShells, useBoardShells } from "./board-shells.tsx";
import { ApprovalCard } from "./cards/approval.tsx";
import { QuestionCard } from "./cards/question.tsx";
import type { MachineLink } from "./link/machine-link.ts";
import { MacFolderAccessDialog } from "./mac-folder-access.tsx";
import { LinkBanner } from "./link-banner.tsx";
import { MachineIcon } from "./machine-icons.tsx";
import { locate } from "./project-tree.ts";
import { FirstMachine } from "./first-machine.tsx";
import { isBlocked, isListLoading } from "./machine-status.ts";
import { NewSession } from "./new-session.tsx";
import { OfflineGuide } from "./offline-guide.tsx";
import { PageHead } from "./page-head.tsx";
import { connText } from "./session-row.tsx";
import { useAgentProjects } from "./agent-projects-store.ts";
import { adoptStarted } from "./project-actions.ts";
import { EMPTY_JOURNAL, orderedItems } from "./transcript/reducer.ts";
import { brand } from "../brand.ts";
import { aiName, errorText, folderName, isChatThread, providerOf, timeAgo, useHub, useMachineViews, useNow, useWatch, type MachineView } from "./use-machines.ts";
import { chatTakesTerminal, observeOffered, sessionPath, threadTerminalOffered } from "./session-mode.tsx";
import { useMachinesCopy } from "./use-machines-copy.ts";
import { usagePath } from "./usage/usage-paths.ts";

const SESSION_PARAM = /^[A-Za-z0-9_-]{1,64}$/;
const RECENT = 8;

interface Placed {
	machine: MachineView;
	thread: ThreadSummary;
}

/** The sessions of the board by what they need, newest first; archived ones stay in the archived list only (as in the AI Agent column). */
export function collect(machines: readonly MachineView[]) {
	const need: Placed[] = [];
	const running: Placed[] = [];
	const idle: Placed[] = [];
	for (const machine of machines) {
		for (const thread of machine.state.threads) {
			if (thread.archived) continue;
			const placed = { machine, thread };
			if (thread.state === ThreadState.WAITING) need.push(placed);
			else if (thread.state === ThreadState.RUNNING || thread.state === ThreadState.QUEUED) running.push(placed);
			else idle.push(placed);
		}
	}
	const newest = (a: Placed, b: Placed) => (a.thread.updatedAt === b.thread.updatedAt ? 0 : a.thread.updatedAt > b.thread.updatedAt ? -1 : 1);
	return { need: need.sort(newest), running: running.sort(newest), idle: idle.sort(newest) };
}

/** "Cần bạn" of every machine: the home of AI Agent. */
export function HomeBoard({ back }: { back: boolean }) {
	const t = useMachinesCopy();
	const hub = useHub();
	const now = useNow();
	const machines = useMachineViews(hub, now);
	const { need, running, idle } = collect(machines);
	const many = machines.length > 1;
	const ready = hub.directory().status !== "loading";
	const loading = machines.some(isListLoading);
	return (
		<div className="mx-scroll">
			<PageHead {...(back ? { back: paths.machines() } : {})} backLabel={t.backToMachines} title={t.agent.home.title} subtitle={t.agent.home.summary(need.length, running.length)} />
			<div className="mx-body">
				{ready && machines.length === 0 && <FirstMachine />}
				{machines.length > 0 && !loading && need.length === 0 && (
					<div className="mx-calm">
						<Icon name="check" />
						<div>
							<strong>{t.agent.home.nothing}</strong>
							<p className="muted">{t.agent.home.nothingBody}</p>
						</div>
					</div>
				)}
				{loading && need.length === 0 && (
					<ul className="mx-rows skeleton" aria-hidden="true">
						<li />
						<li />
					</ul>
				)}
				<Tiles need={need} running={running} showMachine={many} />
				<Recent list={idle.slice(0, RECENT)} showMachine={many} now={now} />
			</div>
		</div>
	);
}

/** One machine's board. */
export function MachineBoard({ machine }: { machine: string }) {
	const t = useMachinesCopy();
	const hub = useHub();
	const now = useNow();
	const search = useSearch();
	const view = useMachineViews(hub, now).find((m) => m.entry.ref === machine);
	const [creating, setCreating] = useState(false);
	const [projects] = useAgentProjects();
	const hasTerminal = view !== undefined && terminalGate(view.state.info) === "available";
	const shells = useBoardShells(view?.link ?? null, hasTerminal && view?.conn.kind === "on");
	// A push opens /ai/<id>?session=<thread>: go straight to that thread.
	useEffect(() => {
		const session = new URLSearchParams(search).get("session");
		if (session !== null && SESSION_PARAM.test(session)) navigate(paths.machineSession(machine, session), { replace: true });
	}, [search, machine]);
	if (view === undefined) {
		return (
			<div className="mx-scroll">
				<PageHead back={aiPaths.manage} backLabel={t.agent.machinesTitle} title={t.agent.title} />
				<div className="mx-body">
					<p className="muted">{hub.directory().status === "loading" ? "" : t.notFound}</p>
				</div>
			</div>
		);
	}
	const { entry, link, state, conn } = view;
	const { need, running, idle } = collect([view]);
	const max = state.maxSessions;
	const shellCount = conn.kind === "on" ? (shells?.length ?? 0) : 0;
	return (
		<div className="mx-scroll" role="region" aria-label={t.agent.machineBoardOf(entry.name)}>
			{/* Opened from the machines list (Quản lý máy), adding a machine or this machine: back goes to that list. */}
			<PageHead back={aiPaths.manage} backLabel={t.agent.machinesTitle} title={entry.name} subtitle={connText(t, conn, now)}>
				{/* The machine's settings, history and version: a labelled button, not an "i" read as help. */}
				<Link to={paths.machineInfo(machine)} className="btn btn-sm mx-btn-ghost" aria-label={t.agent.info} title={t.agent.info} data-id="machine-settings-btn">
					<Icon name="settings" small />
					<span className="hide-narrow">{t.agent.info}</span>
				</Link>
				{/* "Hiệu quả" of every repository on this machine (a project's menu opens one repository's). */}
				<Link to={usagePath(machine, "")} className="btn btn-sm mx-btn-ghost" aria-label={t.usage.open} title={t.usage.open} data-id="machine-usage-btn">
					<Icon name="database" small />
					<span className="hide-narrow">{t.usage.open}</span>
				</Link>
				{/* The machine's terminal: the tabs this device keeps for it, or one new shell. */}
				{!isBlocked(conn) &&
					hasTerminal &&
					(conn.kind === "on" ? (
						<Link to={paths.machineTerminal(machine)} className="btn btn-sm" aria-label={t.board.terminal} title={t.board.terminal} data-id="machine-terminal-btn">
							<MachineIcon name="terminal" small />
							<span className="hide-narrow">{t.board.terminal}</span>
						</Link>
					) : (
						<button type="button" className="btn btn-sm" disabled title={t.machinesPage.needsOnline} aria-label={`${t.board.terminal}: ${t.machinesPage.needsOnline}`}>
							<MachineIcon name="terminal" small />
							<span className="hide-narrow">{t.board.terminal}</span>
						</button>
					))}
				{!isBlocked(conn) && (
					<button
						type="button"
						className="btn btn-primary btn-sm"
						disabled={conn.kind !== "on"}
						title={conn.kind === "on" ? undefined : t.agent.newDisabled(connText(t, conn, now))}
						onClick={() => setCreating(true)}
					>
						<Icon name="plus" small />
						{t.agent.newSession}
					</button>
				)}
			</PageHead>
			<LinkBanner machine={machine} name={entry.name} status={state.status} />
			<div className="mx-body">
				<MacFolderAccessDialog link={link} state={state} />
				{conn.kind === "offline" && <OfflineGuide />}
				{conn.kind === "on" && state.listed && need.length === 0 && running.length === 0 && shellCount === 0 && (
					// The same calm card as the board of every machine.
					<div className="mx-calm">
						<Icon name="check" />
						<strong>{t.board.nothing}</strong>
					</div>
				)}
				<Tiles need={need} running={running} showMachine={false} />
				{conn.kind === "on" && shells !== null && <BoardShells machine={machine} shells={shells} now={now} />}
				<Recent list={idle.slice(0, RECENT)} showMachine={false} now={now} />
				{max > 0 && <p className="note">{t.agent.capacity(state.openSessions, max)}</p>}
			</div>
			{creating && (
				<NewSession
					machine={machine}
					name={entry.name}
					link={link}
					state={state}
					onStarted={(thread) => adoptStarted(projects, { id: entry.id, link, state }, thread).catch(() => undefined)}
					onClose={() => setCreating(false)}
				/>
			)}
		</div>
	);
}

function Tiles({ need, running, showMachine }: { need: readonly Placed[]; running: readonly Placed[]; showMachine: boolean }) {
	const t = useMachinesCopy();
	return (
		<>
			{need.length > 0 && (
				<>
					<h3 className="mx-section">{t.board.need(need.length)}</h3>
					<div className="mx-board">
						{need.map(({ machine, thread }) => (
							<WaitingTile key={`${machine.entry.ref}/${thread.id}`} machine={machine} thread={thread} showMachine={showMachine} />
						))}
					</div>
				</>
			)}
			{running.length > 0 && (
				<>
					<h3 className="mx-section">{t.board.running(running.length)}</h3>
					<div className="mx-board">
						{running.map(({ machine, thread }) => (
							<RunningTile key={`${machine.entry.ref}/${thread.id}`} machine={machine} thread={thread} showMachine={showMachine} />
						))}
					</div>
				</>
			)}
		</>
	);
}

function TileHead({ machine, thread, showMachine, waiting }: { machine: MachineView; thread: ThreadSummary; showMachine: boolean; waiting: boolean }) {
	const t = useMachinesCopy();
	return (
		<>
			<h4>
				{waiting ? <MachineIcon name="help" small /> : <span className="spin" aria-hidden="true" />}
				<Link to={paths.machineSession(machine.entry.ref, thread.id)} className="mx-tile-title">
					{thread.title || t.agent.newSession}
				</Link>
				{thread.pending > 0 && <span className="badge">{thread.pending}</span>}
			</h4>
			<span className="dir">
				{showMachine && `${machine.entry.name} · `}
				{isChatThread(thread) ? (
					<>
						<MachineIcon name="chat" small />
						{brand.appName}
					</>
				) : (
					folderName(thread.dir)
				)}
			</span>
		</>
	);
}

function RunningTile({ machine, thread, showMachine }: { machine: MachineView; thread: ThreadSummary; showMachine: boolean }) {
	const t = useMachinesCopy();
	return (
		<div className="mx-tile">
			<TileHead machine={machine} thread={thread} showMachine={showMachine} waiting={false} />
			<div className="acts">
				<Link to={paths.machineSession(machine.entry.ref, thread.id)} className="btn btn-sm">
					{t.board.open}
				</Link>
				<button
					type="button"
					className="btn btn-sm danger-outline"
					onClick={() => machine.link.request({ case: "threadInterrupt", value: { threadId: thread.id } }).catch(() => undefined)}
				>
					<MachineIcon name="stop" small />
					{t.board.stop}
				</button>
			</div>
		</div>
	);
}

function WaitingTile({ machine, thread, showMachine }: { machine: MachineView; thread: ThreadSummary; showMachine: boolean }) {
	const t = useMachinesCopy();
	const { link, state } = machine;
	useWatch(link, thread.id);
	const items = orderedItems(state.journals.get(thread.id) ?? EMPTY_JOURNAL);
	const ai = aiName(state.info, thread.provider);
	const prompt = items.findLast((i) => (i.body.case === "approval" || i.body.case === "question") && i.body.value.state === PromptState.PENDING);
	const respond = async (answer: Parameters<MachineLink["request"]>[0]) => {
		try {
			await link.request(answer);
		} catch (err) {
			throw new Error(errorText(t, err, ai), { cause: err });
		}
	};
	return (
		<div className="mx-tile need">
			<TileHead machine={machine} thread={thread} showMachine={showMachine} waiting />
			{prompt === undefined ? (
				<p className="muted">{t.board.loading}</p>
			) : prompt.body.case === "approval" ? (
				<ApprovalCard
					compact
					approval={prompt.body.value}
					ai={ai}
					sessionAllow={providerOf(state.info, thread.provider)?.capabilities?.sessionAllow ?? false}
					onDecide={(decision: Decision) =>
						respond({
							case: "threadRespond",
							value: { threadId: thread.id, itemId: prompt.id, expectedRevision: prompt.revision, answer: { case: "decision", value: decision } },
						})
					}
				/>
			) : prompt.body.case === "question" ? (
				<QuestionCard
					compact
					question={prompt.body.value}
					ai={ai}
					onAnswer={(answers) =>
						respond({
							case: "threadRespond",
							value: {
								threadId: thread.id,
								itemId: prompt.id,
								expectedRevision: prompt.revision,
								answer: { case: "answers", value: create(AnswersSchema, { answers: answers.map((values) => ({ values })) }) },
							},
						})
					}
				/>
			) : null}
			<div className="acts">
				<Link to={paths.machineSession(machine.entry.ref, thread.id)} className="btn btn-sm">
					{t.board.open}
				</Link>
			</div>
		</div>
	);
}

function Recent({ list, showMachine, now }: { list: readonly Placed[]; showMachine: boolean; now: number }) {
	const t = useMachinesCopy();
	const [, projects] = useAgentProjects();
	if (list.length === 0) return null;
	return (
		<>
			<h3 className="mx-section">{t.agent.home.recent}</h3>
			<ul className="mx-recent">
				{list.map(({ machine, thread }) => {
					const online = machine.conn.kind === "on";
					const body = (
						<>
							<MachineIcon name="terminal" small />
							<span className="tx">
								<b>{thread.title || t.agent.newSession}</b>
								<small>
									{showMachine && `${machine.entry.name} · `}
									{/* Its project, as the sidebar groups it; the folder when no project holds it. */}
									{isChatThread(thread) ? brand.appName : (locate(projects.projects, machine.entry.id, thread.dir)?.project.name ?? folderName(thread.dir))} · {timeAgo(t, Number(thread.updatedAt), now)}
								</small>
							</span>
							<span className="go">{t.agent.home.resume}</span>
						</>
					);
					return (
						<li key={`${machine.entry.ref}/${thread.id}`}>
							{online ? (
								<Link to={sessionPath(machine.entry.ref, thread, threadTerminalOffered(machine.state.info, thread), observeOffered(machine.state.info, thread.provider), chatTakesTerminal(machine.state.info, thread.provider))} className="mx-recent-row">
									{body}
								</Link>
							) : (
								<div className="mx-recent-row disabled" aria-disabled="true" title={t.agent.openDisabled(connText(t, machine.conn, now))}>
									{body}
								</div>
							)}
						</li>
					);
				})}
			</ul>
		</>
	);
}
