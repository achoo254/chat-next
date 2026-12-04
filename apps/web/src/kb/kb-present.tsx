// A document as slides (/kb/d/<id>/present), cut by kb-slides.ts when it
// opens; loaded only when the user presents. Open to whoever may read the
// document.
//
// - #n is the slide on view (from 1), kept with replaceState: the browser's
//   Back leaves the slides for the page they were opened from instead of
//   stepping through them, and a link with #n opens on that slide.
// - Keys: → Space PageDown next, ← PageUp previous, Home and End, T the
//   contents, F full screen, Esc leaves. A tap on the left third goes back,
//   elsewhere on; a swipe left or right moves, a swipe down leaves. Nothing
//   moves by itself.
import { titleOf } from "./kb-model.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { goBack, Link } from "../router.tsx";
import type { KbDocumentView } from "./kb-api.ts";
import { KEYS, useDocument, useKb } from "./kb-data.ts";
import { KbMarkdown, resolveWikilinks, type MarkdownContext } from "./kb-markdown.tsx";
import { kbPaths } from "./kb-paths.ts";
import { splitSections } from "./kb-sections.ts";
import { buildSlides, slideFromHash, type Slide } from "./kb-slides.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";
import "./kb-present.css";

const SWIPE_PX = 50;
const SWIPE_DOWN_PX = 120;

/** How big a slide's text may be drawn: short text big, long text smaller (the frame never scrolls for it). */
function textSize(chars: number): "l" | "m" | "s" {
	if (chars <= 90) return "l";
	if (chars <= 180) return "m";
	return "s";
}

/** A pointer that starts on something of its own (a link, a button, a scrolling box) is not a tap or a swipe. */
function ownsPointer(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("a, button, [data-scroll]") !== null;
}

/** The slides of a document as built from its passages. */
export function documentSlides(view: KbDocumentView): Slide[] {
	const chunks = splitSections(view.markdown, view.document.lang).map((s) => ({ anchor: s.anchor, heading: s.heading === "" ? null : s.heading, markdown: s.body }));
	return buildSlides({ title: view.document.title, chunks }, view.document.lang);
}

export default function KbPresent({ id }: { id: string }) {
	const { data } = useKb();
	const view = useDocument(id);
	if (view.status === "loading") return <LoadingState onRetry={() => data.reload(KEYS.document(id))} />;
	if (view.status === "error") return <ErrorState error={view.error} onRetry={() => data.reload(KEYS.document(id))} />;
	return <Deck key={id} view={view.value} />;
}

function Deck({ view }: { view: KbDocumentView }) {
	const copy = useKbCopy();
	const id = view.document.id;
	const slides = useMemo(() => documentSlides(view), [view]);
	const [index, setIndex] = useState(() => slideFromHash(window.location.hash, slides.length));
	const current = Math.min(Math.max(index, 0), slides.length - 1);
	const root = useRef<HTMLDivElement>(null);
	const pointer = useRef<{ x: number; y: number; own: boolean } | null>(null);
	const context: MarkdownContext = { copy, wikilink: resolveWikilinks(view.outgoing), imageUrls: view.imageUrls };

	const go = useCallback((to: number) => setIndex(Math.min(Math.max(to, 0), slides.length - 1)), [slides.length]);

	// The address follows the slide on view without adding to the history.
	useEffect(() => {
		const { pathname, search } = window.location;
		window.history.replaceState(window.history.state, "", `${pathname}${search}#${current + 1}`);
	}, [current]);

	const leave = useCallback(() => {
		if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
		goBack(kbPaths.doc(id));
	}, [id]);

	const toggleFullscreen = useCallback(() => {
		if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
		else void root.current?.requestFullscreen?.().catch(() => undefined);
	}, []);

	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			if (event.target instanceof Element && event.target.closest("input, textarea, select")) return;
			switch (event.key) {
				case "ArrowRight":
				case "PageDown":
				case " ":
					event.preventDefault();
					go(current + 1);
					break;
				case "ArrowLeft":
				case "PageUp":
					event.preventDefault();
					go(current - 1);
					break;
				case "Home":
					go(0);
					break;
				case "End":
					go(slides.length - 1);
					break;
				case "t":
				case "T": {
					const toc = slides.findIndex((slide) => slide.kind === "toc");
					go(toc >= 0 ? toc : 0);
					break;
				}
				case "f":
				case "F":
					toggleFullscreen();
					break;
				case "Escape":
					// Esc in full screen leaves full screen first (the browser does it).
					if (!document.fullscreenElement) leave();
					break;
				default:
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [current, go, leave, slides, toggleFullscreen]);

	const onPointerDown = (event: PointerEvent<HTMLElement>): void => {
		pointer.current = { x: event.clientX, y: event.clientY, own: ownsPointer(event.target) };
	};
	const onPointerUp = (event: PointerEvent<HTMLElement>): void => {
		const start = pointer.current;
		pointer.current = null;
		if (start === null || start.own) return;
		const dx = event.clientX - start.x;
		const dy = event.clientY - start.y;
		if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy)) {
			go(current + (dx < 0 ? 1 : -1));
			return;
		}
		if (dy >= SWIPE_DOWN_PX && Math.abs(dy) > Math.abs(dx)) {
			leave();
			return;
		}
		if (Math.abs(dx) > 10 || Math.abs(dy) > 10 || (window.getSelection()?.toString() ?? "") !== "") return;
		const box = event.currentTarget.getBoundingClientRect();
		go(current + (event.clientX - box.left < box.width / 3 ? -1 : 1));
	};

	const slide = slides[current];
	return (
		<div ref={root} className="kb-present" data-id="kb-present">
			<header className="kb-present-top">
				<button type="button" className="kb-present-icon" onClick={leave} aria-label={copy.present.close} title={copy.present.close}>
					✕
				</button>
				<span className="kb-present-counter">{copy.present.counter(current + 1, slides.length)}</span>
				<span className="kb-present-title">{titleOf(view.document, copy)}</span>
				{document.fullscreenEnabled && (
					<button type="button" className="kb-present-icon" onClick={toggleFullscreen} aria-label={copy.present.fullscreen} title={copy.present.fullscreen}>
						⛶
					</button>
				)}
			</header>
			<div className="kb-present-progress" aria-hidden="true">
				<span style={{ width: `${((current + 1) / slides.length) * 100}%` }} />
			</div>
			<main className="kb-present-stage" onPointerDown={onPointerDown} onPointerUp={onPointerUp}>
				{slide !== undefined && (
					<div key={current} className="kb-present-slide" data-kind={slide.kind} aria-live="polite" aria-roledescription="slide" aria-label={copy.present.progress(current + 1, slides.length)}>
						<SlideView slide={slide} context={context} copy={copy} total={slides.length} onGo={go} documentId={id} />
					</div>
				)}
			</main>
			<footer className="kb-present-bottom">
				<button type="button" className="kb-present-nav" onClick={() => go(current - 1)} disabled={current === 0} aria-label={copy.present.prev}>
					←
				</button>
				<p className="kb-present-keys">{copy.present.keys}</p>
				<button type="button" className="kb-present-nav" onClick={() => go(current + 1)} disabled={current === slides.length - 1} aria-label={copy.present.next}>
					→
				</button>
			</footer>
		</div>
	);
}

function Kicker({ label }: { label: string }) {
	return <p className="kb-present-kicker">{label}</p>;
}

function SlideView({ slide, context, copy, total, onGo, documentId }: { slide: Slide; context: MarkdownContext; copy: KbCopy; total: number; onGo: (index: number) => void; documentId: string }): ReactNode {
	const md = (markdown: string) => <KbMarkdown markdown={markdown} context={context} />;
	switch (slide.kind) {
		case "cover":
			return (
				<div className="kb-present-cover">
					<h1>{slide.title}</h1>
					<p className="kb-present-meta">{copy.present.slides(total)}</p>
					<p className="kb-present-meta">{copy.present.start}</p>
				</div>
			);
		case "tldr":
			return (
				<>
					<Kicker label={copy.reader.tldr} />
					<ul className="kb-present-points" data-size={textSize(slide.points.join("").length)}>
						{slide.points.map((point, i) => (
							<li key={i}>{md(point)}</li>
						))}
					</ul>
				</>
			);
		case "toc":
			return (
				<>
					<Kicker label={copy.reader.toc} />
					<ol className="kb-present-toc" data-scroll>
						{slide.items.map((item) => (
							<li key={item.anchor}>
								<button type="button" onClick={() => onGo(item.slide)}>
									{item.title}
								</button>
							</li>
						))}
					</ol>
				</>
			);
		case "section":
			return (
				<div className="kb-present-cover">
					<Kicker label={copy.present.section(slide.index, slide.total)} />
					<h2>{slide.heading}</h2>
				</div>
			);
		case "text":
			return (
				<div className="kb-present-text" data-size={textSize(slide.markdown.length)}>
					{md(slide.markdown)}
				</div>
			);
		case "bullets": {
			const List = slide.ordered ? "ol" : "ul";
			return (
				<List className="kb-present-points" start={slide.ordered ? slide.start : undefined} data-size={textSize(slide.items.join("").length)}>
					{slide.items.map((item, i) => (
						<li key={i}>{md(item)}</li>
					))}
				</List>
			);
		}
		case "step":
			return (
				<div className="kb-present-cover">
					<Kicker label={copy.present.step(slide.step, slide.steps)} />
					<h2>{slide.term}</h2>
					{slide.body !== "" && (
						<div className="kb-present-text" data-size={textSize(slide.body.length)}>
							{md(slide.body)}
						</div>
					)}
				</div>
			);
		case "quote":
			return (
				<figure className="kb-present-quote" data-warning={slide.warning || undefined}>
					<Kicker label={slide.warning ? copy.reader.warning : copy.present.quote} />
					<blockquote data-size={textSize(slide.markdown.length)}>{md(slide.markdown)}</blockquote>
				</figure>
			);
		case "stat":
			return (
				<div className="kb-present-cover">
					<p className="kb-present-figure">{slide.value}</p>
					<div className="kb-present-text" data-size="m">
						{md(slide.caption)}
					</div>
				</div>
			);
		case "code":
			return (
				<>
					<Kicker label={[slide.lang, slide.part === null ? "" : copy.present.codePart(slide.part[0], slide.part[1])].filter((s) => s !== "").join(" · ") || copy.reader.code("")} />
					<pre className="kb-present-code" data-scroll>
						<code>{slide.code}</code>
					</pre>
				</>
			);
		case "table-cards":
			return (
				<div className="kb-present-cards">
					{slide.rows.map((row, i) => (
						<dl key={i} className="kb-present-card">
							{row.map(([name, value]) => (
								<div key={name}>
									<dt>{name}</dt>
									<dd>{md(value)}</dd>
								</div>
							))}
						</dl>
					))}
				</div>
			);
		case "table-link":
			return (
				<div className="kb-present-cover">
					<p className="kb-present-text" data-size="m">
						{copy.present.tableLink}
					</p>
					<Link to={kbPaths.doc(documentId, slide.anchor)} className="btn">
						{copy.present.inReader}
					</Link>
				</div>
			);
		case "image":
			return <div className="kb-present-image">{md(slide.notes)}</div>;
		case "end":
			return (
				<div className="kb-present-cover">
					<Kicker label={copy.present.end} />
					<h2>{slide.title}</h2>
					<button type="button" className="btn" onClick={() => onGo(0)}>
						{copy.present.again}
					</button>
				</div>
			);
	}
}
