// «Nguồn tình báo» (ADR 0041), shown in Knowledge › Nguồn dữ liệu: one list
// for the account, kept on the server with how far each chat was read, and
// the one machine chosen to read it («Máy kéo tin»). Only a machine that
// holds an Advisor key can be chosen (the others show greyed with the
// reason); a machine is known to hold one only while it is connected. Each
// group or channel read through another app has a switch saved on the
// server; a chat hidden from AI cannot be turned on. Each source says how far
// it was read, or why it is not. Loaded with its styles only when the page
// opens.
import { useEffect, useId, useMemo, useState } from "react";
import { brand } from "../brand.ts";
import { KbError, kbErrorKind } from "../kb/kb-api.ts";
import { errorText } from "../kb/kb-errors.ts";
import { kbIntelSourcesClient, type KbIntelSourceList } from "../kb/kb-intel-sources-api.ts";
import { nowSeconds, relativeTime } from "../kb/kb-model.ts";
import { useKbCopy } from "../kb/use-kb-copy.ts";
import { appName } from "../messaging/data/format.ts";
import { useDialogOrder, useServices } from "../messaging/data/services.tsx";
import { ChatAvatar, Switch } from "../messaging/ui/parts.tsx";
import { filterIntelRows, intelApps, intelCandidates, intelProblem, intelRows, intelSourceInput, NO_INTEL_FILTER, readerOptions, type IntelCandidate, type IntelRowFilter, type ReaderOption } from "./intel-sources-model.ts";
import { useHub, useHubPresence, useMachineViews, useNow } from "./use-machines.ts";
import { useMachinesCopy } from "./use-machines-copy.ts";
import "./machines.css";

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly list: KbIntelSourceList };

export default function IntelSourcesPanel() {
	const t = useMachinesCopy();
	const c = t.contacts.intel;
	const { transport, store } = useServices();
	const api = kbIntelSourcesClient(transport);
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let live = true;
		api.list().then(
			(list) => live && setLoad({ kind: "ready", list }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);

	const order = useDialogOrder();
	const candidates = useMemo(() => intelCandidates(order, (id) => store.dialog(id)), [order, store]);

	if (load.kind === "loading") return <p className="muted" role="status" aria-busy="true" />;
	if (load.kind === "error") {
		return (
			<p className="note" role="alert">
				{c.loadFailed}{" "}
				<button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
					{c.retry}
				</button>
			</p>
		);
	}
	return <IntelSources list={load.list} candidates={candidates} onList={(list) => setLoad({ kind: "ready", list })} />;
}

function IntelSources({ list, candidates, onList }: { list: KbIntelSourceList; candidates: readonly IntelCandidate[]; onList: (list: KbIntelSourceList) => void }) {
	const t = useMachinesCopy();
	const c = t.contacts.intel;
	const kbCopy = useKbCopy();
	const { transport } = useServices();
	const api = kbIntelSourcesClient(transport);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const run = async (change: () => Promise<KbIntelSourceList>) => {
		setBusy(true);
		setError("");
		try {
			onList(await change());
		} catch (err) {
			setError(errorText(kbErrorKind(err), kbCopy));
		} finally {
			setBusy(false);
		}
	};
	const [filter, setFilter] = useState<IntelRowFilter>(NO_INTEL_FILTER);
	const queryId = useId();
	const all = intelRows(candidates, list.sources);
	const apps = intelApps(all);
	const rows = filterIntelRows(all, filter);
	const hasReader = list.reader !== null && !list.reader.gone;
	const now = nowSeconds();
	return (
		<div className="mx-intel" data-id="intel-sources">
			<p className="muted">
				{c.hint} {list.sources.length > 0 && <small>{c.count(list.sources.length, list.maxSources)}</small>}
			</p>
			<ReaderPicker list={list} busy={busy} onPick={(machineId) => void run(() => api.setReader(machineId))} />
			{error !== "" && (
				<small className="mx-error" role="alert">
					{error}
				</small>
			)}
			{all.length > 0 && (
				<div className="mx-intel-filter" role="search" aria-label={c.filter.label}>
					<label htmlFor={queryId} className="sr-only">
						{c.filter.query}
					</label>
					<input
						id={queryId}
						className="input"
						type="search"
						placeholder={c.filter.query}
						value={filter.query}
						onChange={(event) => setFilter({ ...filter, query: event.target.value })}
					/>
					<select className="input" aria-label={c.filter.show} value={filter.show} onChange={(event) => setFilter({ ...filter, show: event.target.value as IntelRowFilter["show"] })}>
						<option value="all">{c.filter.all}</option>
						<option value="on">{c.filter.on}</option>
						<option value="off">{c.filter.off}</option>
					</select>
					{apps.length > 1 && (
						<select className="input" aria-label={c.filter.app} value={filter.app} onChange={(event) => setFilter({ ...filter, app: event.target.value })}>
							<option value="">{c.filter.everyApp}</option>
							{apps.map((app) => (
								<option key={app} value={app}>
									{app === "" ? brand.appName : appName(app)}
								</option>
							))}
						</select>
					)}
					<small className="muted" role="status">
						{c.filter.shown(rows.length, all.length)}
					</small>
				</div>
			)}
			{all.length === 0 ? (
				<p className="muted">{c.empty}</p>
			) : rows.length === 0 ? (
				<p className="muted">{c.filter.none}</p>
			) : (
				<ul className="mx-contact-rows" aria-label={c.title}>
					{rows.map(({ candidate, source }) => {
						const problem = source !== undefined ? intelProblem(source, hasReader) : undefined;
						return (
							<li key={candidate.chatId} className="mx-contact" data-key={`i${candidate.chatId}`}>
								<ChatAvatar id={candidate.chatId} name={candidate.name} />
								<div className="mx-contact-main">
									<div className="mx-contact-name">
										<b>{candidate.name}</b>
										{candidate.channel && <span className="mx-tag">{c.channel}</span>}
										<span className="mx-tag" data-app={candidate.app}>
											{candidate.app === "" ? brand.appName : appName(candidate.app)}
										</span>
									</div>
									{source === undefined && candidate.hiddenFromAi && <small className="mx-contact-hidden">{c.hidden}</small>}
									{source !== undefined && problem !== undefined && (
										<small className="mx-contact-hidden" data-state={problem}>
											{c.problem[problem]}
										</small>
									)}
									{source !== undefined && problem === undefined && source.seenSeq !== null && (
										<small className="muted" data-state="ok">
											{c.readTo(source.seenSeq, source.readAt === 0 ? "" : relativeTime(source.readAt, now, kbCopy))}
										</small>
									)}
								</div>
								<div className="mx-contact-acts">
									{/* A source can always be turned off; a hidden chat cannot be turned on. */}
									<Switch
										checked={source !== undefined}
										label={c.readFor(candidate.name)}
										disabled={busy || (candidate.hiddenFromAi && source === undefined)}
										onChange={(on) => void run(() => api.setSource(intelSourceInput(candidate), on))}
									/>
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

/** «Máy kéo tin»: the machines of the account, those without an Advisor key greyed with the reason. */
function ReaderPicker({ list, busy, onPick }: { list: KbIntelSourceList; busy: boolean; onPick: (machineId: number) => void }) {
	const t = useMachinesCopy();
	const c = t.contacts.intel;
	const kbCopy = useKbCopy();
	const hub = useHub();
	useHubPresence(hub);
	const views = useMachineViews(hub, useNow());
	const options = readerOptions(views);
	const id = useId();
	const reader = list.reader;
	const chosen = reader?.machineId ?? 0;
	// The chosen machine shows even when the directory no longer lists it.
	const listed: ReaderOption[] =
		reader !== null && !options.some((o) => o.machineId === reader.machineId) ? [...options, { machineId: reader.machineId, name: reader.name, blocked: "offline" }] : options;
	const label = (o: ReaderOption) => (o.blocked === undefined ? o.name : `${o.name} (${c.blocked[o.blocked]})`);
	let status: string;
	if (reader === null) status = c.problem.noReader;
	else if (reader.gone) status = c.readerGone(reader.name);
	else status = reader.seenAt === 0 ? c.readerNever : c.readerSeen(relativeTime(reader.seenAt, nowSeconds(), kbCopy));
	return (
		<div className="mx-intel-reader" data-id="intel-reader">
			<label htmlFor={id}>
				<b>{c.reader}</b>
			</label>
			<select id={id} className="input" value={chosen} disabled={busy} onChange={(event) => onPick(Number(event.target.value))}>
				<option value={0}>{c.noReader}</option>
				{listed.map((o) => (
					<option key={o.machineId} value={o.machineId} disabled={o.blocked !== undefined && o.machineId !== chosen}>
						{label(o)}
					</option>
				))}
			</select>
			<small className="muted">{c.readerHint}</small>
			<small className={reader === null || reader.gone ? "mx-contact-hidden" : "muted"} role="status">
				{status}
			</small>
		</div>
	);
}
