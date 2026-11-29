// The read-only parts of the reply card (reply-assistant-card.tsx): who asks
// (from the contact profile at once, before any analysis), what they need
// and mean, the context, and the facts looked up with their sources.
import type { AnalysisFact, AnalysisResult } from "../data/reply-analysis.ts";
import type { ContactProfile, OpenItem, ProfilePrefill } from "../data/reply-assistant-api.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";

/** Who asks: the sender of the newest message waiting for an answer, else the person the analysis names, else the private chat's other person. */
export function askerId(pendingSender: number, result: AnalysisResult | null, privatePeer: number): number {
	if (pendingSender !== 0) return pendingSender;
	if (result !== null && result.asker.userId !== 0) return result.asker.userId;
	return privatePeer;
}

/** What «Thêm vào danh bạ» fills in from an analysis. */
export function prefillOf(name: string, result: AnalysisResult | null): ProfilePrefill {
	return {
		displayName: result !== null && result.asker.name !== "" ? result.asker.name : name,
		role: result?.asker.role ?? "",
		projects: result?.asker.projects ?? [],
	};
}

export function AskerPart({ t, profile, items, name, summary, onAdd }: { t: ReplyCopy; profile: ContactProfile | undefined; items: readonly OpenItem[]; name: string; summary: string; onAdd: (() => void) | null }) {
	const details = profile === undefined ? [] : [profile.role === "" ? "" : t.roles[profile.role], profile.department, profile.projects.join(", ")].filter((part) => part !== "");
	return (
		<section className="ra-part" data-id="reply-asker">
			<h4>{t.reply.asker}</h4>
			<p>
				<strong>{profile?.displayName ?? name}</strong>
				{details.length > 0 && ` · ${details.join(" · ")}`}
				{profile === undefined && name !== "" && <span className="muted"> · {t.reply.notInContacts}</span>}
			</p>
			{summary !== "" && <p className="muted">{summary}</p>}
			{items.length > 0 && (
				<>
					<p className="muted">{t.reply.openItems(items.length)}</p>
					<ul>
						{items.map((item) => (
							<li key={item.id}>{item.text}</li>
						))}
					</ul>
				</>
			)}
			{onAdd !== null && (
				<div className="ra-actions">
					<button type="button" className="chip" onClick={onAdd}>
						{t.reply.addContact}
					</button>
				</div>
			)}
		</section>
	);
}

/** Where a fact without a link was read: its source and what was read there. */
function sourceLabel(fact: AnalysisFact): string {
	return [fact.source, fact.ref].filter((part) => part !== "").join(" · ");
}

/** Parts 2 to 4 of the card; "Chưa có" in a part the analysis left empty. */
export function ResultParts({ t, result }: { t: ReplyCopy; result: AnalysisResult }) {
	const empty = <p className="muted">{t.reply.empty}</p>;
	return (
		<>
			<section className="ra-part" data-id="reply-intent">
				<h4>{t.reply.intent}</h4>
				{result.intent === "" ? empty : <p>{result.intent}</p>}
				{result.subtext !== "" && (
					<p>
						<span className="muted">{t.reply.subtext}: </span>
						{result.subtext}
					</p>
				)}
			</section>
			<section className="ra-part" data-id="reply-context">
				<h4>{t.reply.context}</h4>
				{result.context.length === 0 ? empty : result.context.map((line) => <p key={line}>{line}</p>)}
			</section>
			<section className="ra-part" data-id="reply-facts">
				<h4>{t.reply.facts}</h4>
				{result.facts.length === 0 ? (
					empty
				) : (
					<ul>
						{result.facts.map((fact) => (
							<li key={`${fact.text}
${fact.url}`}>
								{fact.text}
								{fact.url !== "" ? (
									<>
										{" "}
										<a href={fact.url} target="_blank" rel="noopener noreferrer">
											{fact.ref || fact.source || fact.url}
										</a>
									</>
								) : (
									sourceLabel(fact) !== "" && <span className="muted"> ({sourceLabel(fact)})</span>
								)}
							</li>
						))}
					</ul>
				)}
				{result.missingSources.length > 0 && <p className="muted" data-id="reply-missing-sources">{t.reply.missingSources(result.missingSources.join(", "))}</p>}
			</section>
		</>
	);
}
