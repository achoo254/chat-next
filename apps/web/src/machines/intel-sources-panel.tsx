// «Nguồn tình báo» (ADR 0037), shown in Knowledge › Nguồn dữ liệu: the groups
// and channels read through another app, each with a switch that makes the
// machine read it for security news. Only the machine keeps the list (frames
// ChatIntelList, ChatIntelSet, ChatIntelRemove); a chat hidden from AI cannot
// be turned on, and a machine older than tunelo 3.74.0 is told to update.
// The machine is the one the AI panel uses by default (pickable when the
// account has several). Loaded with its styles only when the page opens.
import { useEffect, useMemo, useState } from "react";
import type { ChatIntelItem } from "@achoo254/chat-proto/remote/remote";
import { brand } from "../brand.ts";
import { appName } from "../messaging/data/format.ts";
import { useDialogOrder, useServices } from "../messaging/data/services.tsx";
import { ChatAvatar, Switch } from "../messaging/ui/parts.tsx";
import { pickTarget, rememberMachine, rememberedMachine } from "../messaging/ui/use-chat-ai.ts";
import { Link, paths } from "../router.tsx";
import { AGENT_CHAT_INTEL, versionAtLeast } from "./agent-version.ts";
import { aiPaths } from "./ai-paths.ts";
import { intelCandidates, intelRows, intelSet, type IntelCandidate } from "./contacts-model.ts";
import { errorText, useHub, useHubPresence, useMachineViews, useNow, type MachineView } from "./use-machines.ts";
import { useMachinesCopy } from "./use-machines-copy.ts";
import "./machines.css";

export default function IntelSourcesPanel() {
	const t = useMachinesCopy();
	const c = t.contacts.intel;
	const { store, self } = useServices();
	const order = useDialogOrder();
	const hub = useHub();
	useHubPresence(hub);
	const views = useMachineViews(hub, useNow());
	const [picked, setPicked] = useState(() => rememberedMachine(self.id));
	const targetRef = pickTarget(views, picked);
	const target = views.find((v) => v.entry.ref === targetRef) ?? null;
	const info = target?.state.info ?? null;
	const online = target !== null && target.conn.kind === "on" && info !== null;
	const able = online && info !== null && versionAtLeast(info.agentVersion, AGENT_CHAT_INTEL);
	const items: readonly ChatIntelItem[] = able && target !== null ? (target.state.chatIntel ?? []) : [];
	const candidates = useMemo(() => intelCandidates(order, (id) => store.dialog(id)), [order, store]);

	// The machine's sources, once it can say; later changes come pushed.
	const link = target?.link ?? null;
	useEffect(() => {
		if (link !== null && able) link.request({ case: "chatIntelList", value: {} }).catch(() => undefined);
	}, [link, able]);

	const pick = (ref: string) => {
		setPicked(ref);
		rememberMachine(self.id, ref);
	};

	let body;
	if (target === null) {
		body = (
			<p className="note" role="status">
				{t.contacts.noMachine} <Link to={aiPaths.manage}>{t.contacts.manage}</Link>
			</p>
		);
	} else if (!online) {
		body = (
			<p className="note" role="status">
				{c.offline(target.entry.name)}
			</p>
		);
	} else if (!able) {
		body = (
			<p className="note" role="status">
				{c.outdated} <Link to={paths.machineInfo(target.entry.ref)}>{t.contacts.update}</Link>
			</p>
		);
	} else {
		body = <IntelList candidates={candidates} items={items} target={target} />;
	}
	return (
		<div className="mx-intel" data-id="intel-sources">
			<p className="muted">
				{c.hint} {items.length > 0 && <small>{c.count(items.length)}</small>}
			</p>
			{views.length > 1 && target !== null && (
				<select className="input mx-contacts-machine" aria-label={t.contacts.machine} title={target.entry.name} value={target.entry.ref} onChange={(event) => pick(event.target.value)}>
					{views.map((v) => (
						<option key={v.entry.ref} value={v.entry.ref}>
							{v.entry.name}
						</option>
					))}
				</select>
			)}
			{body}
		</div>
	);
}

/** The candidates, sources first, each with its switch. */
function IntelList({ candidates, items, target }: { candidates: readonly IntelCandidate[]; items: readonly ChatIntelItem[]; target: MachineView }) {
	const t = useMachinesCopy();
	const c = t.contacts.intel;
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const rows = intelRows(candidates, items);
	const ai = target.state.info?.providers[0]?.name ?? "AI";
	const toggle = async (candidate: IntelCandidate, on: boolean) => {
		setBusy(true);
		setError("");
		try {
			if (on) await target.link.request({ case: "chatIntelSet", value: intelSet(candidate) });
			else await target.link.request({ case: "chatIntelRemove", value: { chatId: BigInt(candidate.chatId) } });
		} catch (err) {
			setError(errorText(t, err, ai));
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			{error !== "" && (
				<small className="mx-error" role="alert">
					{error}
				</small>
			)}
			{rows.length === 0 ? (
				<p className="muted">{c.empty}</p>
			) : (
				<ul className="mx-contact-rows" aria-label={c.title}>
					{rows.map(({ candidate, source, problem }) => (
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
								{candidate.hiddenFromAi && <small className="mx-contact-hidden">{c.hidden}</small>}
								{source && problem !== undefined && !candidate.hiddenFromAi && (
									<small className="mx-contact-hidden" data-state={problem}>
										{c.problem[problem]}
									</small>
								)}
							</div>
							<div className="mx-contact-acts">
								{/* A source can always be turned off; a hidden chat cannot be turned on. */}
								<Switch checked={source} label={c.readFor(candidate.name)} disabled={busy || (candidate.hiddenFromAi && !source)} onChange={(on) => void toggle(candidate, on)} />
							</div>
						</li>
					))}
				</ul>
			)}
		</>
	);
}
