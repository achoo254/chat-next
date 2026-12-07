// "Tìm kiếm" (approved mockup Search.dc.html): keyword search on the server,
// in «Của tôi» first; «Thư viện» and «Tất cả» are the user's own choice, and
// every scope holds only the user's own documents. Words match with or
// without their accents. When nothing matches, the server may offer a close
// word («Có phải bạn muốn tìm…»), which is only a suggestion: the query is
// never changed behind the user's back. A query of several words that finds
// few documents with all of them also lists, apart, «Kết quả gần đúng»:
// documents with some of the words. Excerpts are text, never markup.
// Beside it, the user's AI machine searches by meaning (ADR 0035): its
// documents not already listed come below as «Theo nghĩa» when it answers
// in time; the keyword results never wait for it. A query longer than the
// keyword search takes (more than 8 words) is searched by meaning only, and
// the page says so: it never cuts the query to fit. With nothing typed the
// page lists the user's tags, and ?tag= lists a tag's documents
// (kb-tag-browse.tsx): people's former collections and the Library topics
// are tags now.
import { kbPaths } from "./kb-paths.ts";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { Link, navigate, useSearch } from "../router.tsx";
import { KbError, type KbMeaningResult, type KbSearchHit, type KbSearchScope } from "./kb-api.ts";
import { stateLabel } from "./kb-doc-row.tsx";
import { useCollections, useKb } from "./kb-data.ts";
import { CollectionTree, kindLabel, titleOf } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { passageAnchor } from "./kb-sections.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { TagIndex, TagPage } from "./kb-tag-browse.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

const MAX_CHARS = 200;
const MAX_WORDS = 8;
const SCOPES: readonly KbSearchScope[] = ["personal", "library", "all"];

/** Whether the server searches the query at all (kb.proto bounds; by meaning takes up to 200 characters). */
export function queryFits(query: string): boolean {
	return query.length <= MAX_CHARS;
}

/** Whether the keyword search takes the query too (at most 8 words). */
export function keywordsFit(query: string): boolean {
	return queryFits(query) && query.split(/\s+/).filter((w) => w !== "").length <= MAX_WORDS;
}

type Results =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: KbError }
	| { readonly status: "ready"; readonly hits: readonly KbSearchHit[]; readonly nextOffset: number; readonly suggestion: string; readonly near: readonly KbSearchHit[]; readonly more: boolean };

/** «Tìm kiếm», or a tag's documents when the address names one (?tag=). */
export function SearchPage() {
	const params = new URLSearchParams(useSearch());
	const tag = (params.get("tag") ?? "").trim();
	return tag === "" ? <KeywordSearch query={(params.get("q") ?? "").trim()} /> : <TagPage tag={tag} />;
}

function KeywordSearch({ query }: { query: string }) {
	const copy = useKbCopy();
	const { api } = useKb();
	const [scope, setScope] = useState<KbSearchScope>("personal");
	const [draft, setDraft] = useState({ for: query, text: query });
	const text = draft.for === query ? draft.text : query;
	const [attempt, setAttempt] = useState(0);
	// Each answer is kept with the search it answers; another search shows the loader until its own is in.
	const [answer, setAnswer] = useState<{ readonly key: string; readonly results: Results }>({ key: "", results: { status: "loading" } });
	const searchKey = `${scope}\n${String(attempt)}\n${query}`;
	const results: Results = answer.key === searchKey ? answer.results : { status: "loading" };
	const setResults = (next: Results) => setAnswer({ key: searchKey, results: next });
	// The search by meaning of this search, or undefined while it runs.
	const [meaning, setMeaning] = useState<{ readonly key: string; readonly result: KbMeaningResult | undefined }>({ key: "", result: undefined });
	const meaningResult = meaning.key === searchKey ? meaning.result : undefined;
	const collections = useCollections();
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	const fits = queryFits(query);
	const keywords = keywordsFit(query);

	useEffect(() => {
		if (query === "" || !queryFits(query)) return;
		let active = true;
		const key = `${scope}\n${String(attempt)}\n${query}`;
		if (keywordsFit(query)) {
			api.search(query, scope, 0).then(
				(r) => {
					if (active) setAnswer({ key, results: { status: "ready", hits: r.hits, nextOffset: r.nextOffset, suggestion: r.suggestion, near: r.near, more: false } });
				},
				(err: unknown) => {
					if (active) setAnswer({ key, results: { status: "error", error: err instanceof KbError ? err : new KbError("other") } });
				},
			);
		}
		// The machine's answer may come before or after the keywords; a failed call says only that it failed.
		api.searchByMeaning(query, scope).then(
			(r) => {
				if (active) setMeaning({ key, result: r });
			},
			() => {
				if (active) setMeaning({ key, result: { state: "failed", hits: [] } });
			},
		);
		return () => {
			active = false;
		};
	}, [api, query, scope, attempt]);

	const loadMore = () => {
		if (results.status !== "ready" || results.nextOffset === 0) return;
		const before = results;
		setResults({ ...before, more: true });
		api.search(query, scope, before.nextOffset).then(
			(r) => setResults({ status: "ready", hits: [...before.hits, ...r.hits], nextOffset: r.nextOffset, suggestion: "", near: before.near, more: false }),
			() => setResults({ ...before, more: false }),
		);
	};

	const submit = (event: FormEvent) => {
		event.preventDefault();
		navigate(kbPaths.search(text.trim()), { replace: true });
	};

	let body: ReactNode;
	if (query === "")
		body = (
			<>
				<p className="muted">{copy.search.start}</p>
				<TagIndex />
			</>
		);
	else if (!fits)
		body = (
			<p className="note warn" role="alert">
				{copy.search.tooLong}
			</p>
		);
	else if (!keywords)
		body = (
			<>
				<p className="note" role="status">
					{meaningResult?.state === "machine_off" ? copy.search.longQueryOff : copy.search.longQuery}
				</p>
				<MeaningResults result={meaningResult} listed={[]} tree={tree} />
			</>
		);
	else if (results.status === "loading") body = <LoadingState />;
	else if (results.status === "error") body = <ErrorState error={results.error} onRetry={() => setAttempt((n) => n + 1)} />;
	else {
		const none = results.hits.length === 0;
		body = (
			<>
				<p className="muted" aria-live="polite">
					{none ? (results.near.length > 0 ? copy.search.noneAll : copy.search.none) : copy.search.summary(results.hits.length, scope, results.nextOffset !== 0)}
					{none && scope === "personal" && ` ${copy.search.noneLibrary}`}
				</p>
				{results.suggestion !== "" && (
					<p className="kb-suggest">
						{copy.search.suggest}{" "}
						<Link to={kbPaths.search(results.suggestion)}>
							<strong>{results.suggestion}</strong>
						</Link>
						?
					</p>
				)}
				{results.hits.length > 0 && <HitList hits={results.hits} tree={tree} />}
				{results.nextOffset !== 0 && (
					<button type="button" className="btn" aria-busy={results.more} onClick={loadMore}>
						{copy.search.more}
					</button>
				)}
				<MeaningResults result={meaningResult} listed={[...results.hits, ...results.near]} tree={tree} />
				{results.near.length > 0 && (
					<section className="kb-near" aria-label={copy.search.near}>
						<h2>{copy.search.near}</h2>
						<p className="muted">{copy.search.nearNote}</p>
						<HitList hits={results.near} tree={tree} />
					</section>
				)}
			</>
		);
	}

	return (
		<div className="kb-page kb-search">
			<PageHead title={copy.search.title} />
			<form role="search" onSubmit={submit} className="kb-search-form">
				<label className="search-field">
					<Icon name="search" small />
					<span className="sr-only">{copy.search.label}</span>
					<input
						type="search"
						value={text}
						placeholder={copy.search.placeholder}
						enterKeyHint="search"
						maxLength={MAX_CHARS}
						onChange={(event) => setDraft({ for: query, text: event.target.value })}
					/>
				</label>
			</form>
			<div className="kb-scopes" role="group" aria-label={copy.search.scopeLabel}>
				{SCOPES.map((s) => (
					<button key={s} type="button" className={scope === s ? "btn btn-sm btn-primary" : "btn btn-sm"} aria-pressed={scope === s} onClick={() => setScope(s)}>
						{copy.search.scopes[s]}
					</button>
				))}
			</div>
			{keywords && (meaningResult === undefined || meaningResult.state === "machine_off") && <p className="kb-note">{copy.search.keywordNote}</p>}
			{body}
		</div>
	);
}

/** «Theo nghĩa»: the machine's documents that the keyword groups do not list already, or why there are none. */
function MeaningResults({ result, listed, tree }: { readonly result: KbMeaningResult | undefined; readonly listed: readonly KbSearchHit[]; readonly tree: CollectionTree }) {
	const copy = useKbCopy();
	if (result === undefined)
		return (
			<p className="muted kb-meaning-wait" aria-live="polite">
				{copy.search.meaningLoading}
			</p>
		);
	if (result.state === "machine_off") return null;
	const shown = new Set(listed.map((h) => h.document.id));
	const hits = result.hits.filter((h) => !shown.has(h.document.id));
	const note =
		result.state === "no_permission"
			? copy.search.meaningNoPermission
			: result.state === "no_answer"
				? copy.search.meaningNoAnswer
				: result.state === "failed"
					? copy.search.meaningFailed
					: hits.length === 0
						? copy.search.meaningNone
						: "";
	if (note !== "")
		return (
			<p className="muted kb-meaning-note" aria-live="polite">
				{note}
			</p>
		);
	return (
		<section className="kb-near kb-meaning" aria-label={copy.search.meaning}>
			<h2>{copy.search.meaning}</h2>
			<p className="muted">{copy.search.meaningNote}</p>
			<HitList hits={hits} tree={tree} />
		</section>
	);
}

function HitList({ hits, tree }: { readonly hits: readonly KbSearchHit[]; readonly tree: CollectionTree }) {
	const copy = useKbCopy();
	return (
		<ol className="kb-hits">
			{hits.map((hit, i) => (
				<li key={`${hit.document.id}:${hit.anchor}:${i}`}>
					<Link to={kbPaths.doc(hit.document.id, hit.anchor === "" ? "" : passageAnchor(hit.anchor))} className="kb-hit">
						<strong>{titleOf(hit.document, copy)}</strong>
						{hit.heading !== "" && <span className="kb-hit-heading">{hit.heading}</span>}
						<span className="kb-hit-snippet">
							{hit.snippet.map((part, j) => (part.match ? <mark key={j}>{part.text}</mark> : <span key={j}>{part.text}</span>))}
						</span>
						<span className="muted kb-hit-meta">
							{[
								hit.document.scope === "library" ? copy.badge.library : "",
								hit.document.collectionId === "" ? "" : (tree.get(hit.document.collectionId)?.name ?? ""),
								kindLabel(hit.document, copy),
								stateLabel(hit.document, tree, copy),
							]
								.filter((part) => part !== "")
								.join(" · ")}
						</span>
					</Link>
				</li>
			))}
		</ol>
	);
}
