// A Knowledge document shown beside the conversation, in the chat's AI
// panel (kb-beside-context.ts): the reader as on Knowledge's own page, with
// a way back to the AI session and one to open the document in Knowledge.
// The session underneath stays as it was. Loaded only when a document is
// opened this way; the server's switch is asked first, as Knowledge does.
import { useEffect, useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { Link } from "../router.tsx";
import { KbError, type KbStatus } from "./kb-api.ts";
import { kbClient } from "./kb-client.ts";
import { KbContext, kbDataFor } from "./kb-data.ts";
import { kbPaths } from "./kb-paths.ts";
import { Reader } from "./kb-reader.tsx";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";
import "./kb.css";

type StatusLoad = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly status: KbStatus };

export default function KbBeside({ id, onBack }: { id: string; onBack: () => void }) {
	const copy = useKbCopy();
	const { transport, self } = useServices();
	const api = kbClient(transport);
	const data = kbDataFor(api);
	const [load, setLoad] = useState<StatusLoad>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let active = true;
		api.status().then(
			(status) => active && setLoad(status.readable ? { kind: "ready", status } : { kind: "error", error: new KbError("disabled") }),
			(err: unknown) => active && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			active = false;
		};
	}, [api, attempt]);

	let body;
	if (load.kind === "loading") body = <LoadingState />;
	else if (load.kind === "error")
		body = (
			<ErrorState
				error={load.error}
				onRetry={() => {
					setLoad({ kind: "loading" });
					setAttempt((n) => n + 1);
				}}
			/>
		);
	else
		body = (
			<KbContext value={{ api, data, selfId: self.id, status: load.status }}>
				<Reader id={id} />
			</KbContext>
		);
	return (
		<section className="kb kb-beside" aria-label={copy.beside.region}>
			<div className="kb-beside-bar">
				<button type="button" className="btn btn-sm" onClick={onBack}>
					<Icon name="back" small />
					{copy.beside.back}
				</button>
				<Link to={kbPaths.doc(id)} className="btn btn-sm">
					<Icon name="external" small />
					{copy.beside.open}
				</Link>
			</div>
			{body}
		</section>
	);
}
