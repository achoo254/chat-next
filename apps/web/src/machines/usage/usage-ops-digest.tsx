// "Gửi tóm tắt vào nhóm vận hành" of the "Hiệu quả" page: the machine's daily
// and weekly digests and plan usage warnings into the chat's operators'
// group (tunelo 3.37.0+; an older machine sends no opsDigest and the switch
// is not shown). Switched on here, the machine is the one chosen to send the
// digests; the machine writes each change to its consent log.
import type { UsageOpsDigest } from "@achoo254/chat-proto/remote/remote";
import { useMachinesCopy } from "../use-machines-copy.ts";
import { moment } from "./usage-format.ts";

export function OpsDigestSwitch({ digest, busy, onSet }: { digest: UsageOpsDigest; busy: boolean; onSet: (on: boolean) => void }) {
	const u = useMachinesCopy().usage;
	const o = u.opsDigest;
	const last = Number(digest.lastSentAt);
	return (
		<section className="mx-card" aria-labelledby="usage-ops-digest-title" data-id="usage-ops-digest">
			<h3 id="usage-ops-digest-title">{o.title}</h3>
			<p className="note">{o.note}</p>
			<ul className="mx-usage-switches">
				<li>
					<label>
						<input type="checkbox" checked={digest.enabled} disabled={busy} onChange={() => onSet(!digest.enabled)} data-id="usage-ops-digest-switch" />
						<span>{o.label}</span>
					</label>
				</li>
			</ul>
			{digest.enabled && !digest.refused && <p className="note">{digest.chosen ? o.chosen : o.fallback}</p>}
			{digest.enabled && digest.refused && (
				<p className="mx-warn" role="note" data-id="usage-ops-digest-refused">
					{o.refused}
				</p>
			)}
			{last > 0 && <p className="note">{o.lastSent(moment(u, last))}</p>}
		</section>
	);
}
