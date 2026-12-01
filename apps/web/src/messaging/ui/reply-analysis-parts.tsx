// The read-only parts of the reply card (reply-assistant-card.tsx): who asks
// (from the contact profile at once, before any analysis), whose an older
// result is, which profiles AI leaves alone, what the analysis does not take
// in, what they need and mean, the context, and the facts looked up with
// their sources.
import { useI18n } from "../../i18n/i18n.tsx";
import { clock, fullDate } from "../data/format.ts";
import type { AnalysisFact, AnalysisResult } from "../data/reply-analysis.ts";
import { UNREAD_COUNT_MAX, type ChatAnalysisState, type ContactProfile, type OpenItem, type ProfilePrefill } from "../data/reply-assistant-api.ts";
import { useUser } from "../data/services.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";

/**
 * The ids of whom to answer and of whom the analysis is about (0: not known). While messages wait, whom to answer is
 * their newest sender, never whoever an earlier analysis named. A private chat has one other person to answer, but
 * its analysis may name someone else (a request passed on): only one that names nobody is about the other person.
 */
export function replyPeopleIds(input: { readonly pending: boolean; readonly sender: number; readonly result: AnalysisResult | null; readonly privatePeer: number }): { readonly asker: number; readonly analysed: number } {
	const analysed = input.result === null ? 0 : input.result.asker.userId || input.privatePeer;
	return { asker: input.privatePeer || (input.pending ? input.sender : analysed), analysed };
}

/** What «Thêm vào danh bạ» fills in: what the analysis says only when it is about that person (`result`), else the name alone. */
export function prefillOf(name: string, result: AnalysisResult | null): ProfilePrefill {
	return {
		displayName: result !== null && result.asker.name !== "" ? result.asker.name : name,
		role: result?.asker.role ?? "",
		projects: result?.asker.projects ?? [],
	};
}

/** Messages the analysis has not read; "" when there are none. */
export function unreadNotice(t: ReplyCopy, people: { readonly unread: boolean; readonly asker: { readonly name: string } }): string {
	if (!people.unread) return "";
	return people.asker.name === "" ? t.reply.unreadUnknown : t.reply.unread(people.asker.name);
}

/** What the stored analysis does not take in besides new messages that wait: what the user wrote since, and what did not fit. */
export function BehindPart({ t, state }: { t: ReplyCopy; state: Pick<ChatAnalysisState, "unread" | "ownerWroteSince"> }) {
	const { locale } = useI18n();
	const { unread } = state;
	const at = (seconds: number) => `${clock(seconds, locale)} ${fullDate(seconds, locale)}`;
	const number = (n: number) => new Intl.NumberFormat(locale).format(n);
	const count = unread === null ? "" : unread.count > UNREAD_COUNT_MAX ? t.reply.moreThan(number(UNREAD_COUNT_MAX)) : number(unread.count);
	return (
		<>
			{state.ownerWroteSince && <p className="ra-status">{t.reply.ownerWrote}</p>}
			{unread !== null && (
				<p className="ra-status" data-tone="warn">
					{t.reply.unreadRange(at(unread.firstDate), at(unread.lastDate), count)}
				</p>
			)}
		</>
	);
}

function WithheldRow({ t, id, profile, onOpen }: { t: ReplyCopy; id: number; profile: ContactProfile | undefined; onOpen: (userId: number) => void }) {
	const user = useUser(id);
	const name = profile?.displayName || (user?.name ?? "");
	return (
		<div className="ra-withheld">
			<p>{t.reply.withheld(name)}</p>
			<button type="button" className="btn btn-sm" aria-label={t.reply.openProfileOf(name)} onClick={() => onOpen(id)}>
				{t.reply.openProfile}
			</button>
		</div>
	);
}

/** The profiles in the chat whose summary and topics AI leaves alone, whoever waits, and what the user can do. Whom they name is not said. */
export function WithheldPart({ t, ids, profiles, onOpen }: { t: ReplyCopy; ids: readonly number[]; profiles: readonly ContactProfile[]; onOpen: (userId: number) => void }) {
	return (
		<section className="ra-part" data-id="reply-withheld">
			<h4>{t.reply.withheldTitle}</h4>
			{ids.map((id) => (
				<WithheldRow key={id} t={t} id={id} profile={profiles.find((p) => p.userId === id)} onOpen={onOpen} />
			))}
			<details className="ra-pasted">
				<summary>{t.reply.withheldHow}</summary>
				<p>{t.reply.withheldWhy}</p>
				<ul>
					<li>{t.reply.withheldShow}</li>
					<li>{t.reply.withheldRewrite}</li>
				</ul>
			</details>
		</section>
	);
}

/** Over a result that is not about whom to answer: whose it is, and who they are; `old` when messages wait that it has not read. */
export function ResultOwnerPart({ t, name, summary, old }: { t: ReplyCopy; name: string; summary: string; old: boolean }) {
	const title = old ? (name === "" ? t.reply.previousUnknown : t.reply.previous(name)) : name === "" ? t.reply.resultUnknown : t.reply.resultOf(name);
	return (
		<section className="ra-part" data-id="reply-previous">
			<h4>{title}</h4>
			{summary !== "" && <p className="muted">{summary}</p>}
		</section>
	);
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
