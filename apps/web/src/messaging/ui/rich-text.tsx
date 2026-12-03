// Message text rendered from entities (ADR 0004): offsets are UTF-16 units,
// entities nest but never partially overlap. Nothing is inserted as HTML;
// every link goes through the scheme allowlist, and links off the tenant's
// own sites ask before opening. Links, e-mails, @mentions and #hashtags of
// the plain text are detected here too, with the server's rules
// (detectEntities, loaded lazily from entity-detection.ts), so messages
// stored before the server added them show the same way.
import { useEffect, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { isAllowedUrl, mentionsUser, normalizeLinkUrl, type MessageEntity } from "@achoo254/chat-core";
import { brand } from "../../brand.ts";
import { Icon } from "../../components/icon.tsx";
import { matchRoute, navigate } from "../../router.tsx";
import { useCopy } from "../copy/use-copy.ts";
import { hostOf, isTrustedHost } from "../data/format.ts";
import { useServices } from "../data/services.tsx";
import { EmailEntity } from "./email-entity.tsx";
import { MentionEntity } from "./mention-entity.tsx";
import { copyText } from "./parts.tsx";
import { withEmoji } from "./emoji-text.tsx";
import { serverHost, serverOrigin } from "../../server-origin.ts";

const APP_SCHEME = brand.urlScheme;
/** Most entities a message holds (server/internal/chat entitiesMax), detected ones included. */
const ENTITIES_MAX = 100;

type Detect = (typeof import("./entity-detection.ts"))["detectEntities"];

// The detector chunk, shared by every message: null until it has loaded.
let detect: Detect | null = null;
let loadingDetector: Promise<void> | null = null;
const detectorListeners = new Set<() => void>();

function loadDetector(): void {
	loadingDetector ??= import("./entity-detection.ts").then(
		(module) => {
			detect = module.detectEntities;
			for (const listener of [...detectorListeners]) listener();
		},
		() => {
			// Offline or a stale deploy: messages keep their own entities; the next message tries again.
			loadingDetector = null;
		},
	);
}

function subscribeDetector(listener: () => void): () => void {
	detectorListeners.add(listener);
	return () => detectorListeners.delete(listener);
}

/** The detector once loaded (loading starts with the first message shown), null before. */
function useDetector(): Detect | null {
	const current = useSyncExternalStore(subscribeDetector, () => detect);
	useEffect(() => {
		if (current === null) loadDetector();
	}, [current]);
	return current;
}

/** The message's entities plus the links, e-mails, mentions and hashtags its plain text holds. */
function withDetectedEntities(text: string, entities: readonly MessageEntity[], find: Detect | null): readonly MessageEntity[] {
	const detected = find === null ? [] : find(text, entities, APP_SCHEME, ENTITIES_MAX - entities.length);
	return detected.length === 0 ? entities : [...entities, ...detected];
}

interface Node {
	readonly entity: MessageEntity | null;
	readonly start: number;
	readonly end: number;
	readonly children: Node[];
}

/** Builds the entity tree; invalid or partially overlapping entities are dropped. */
export function entityTree(text: string, entities: readonly MessageEntity[]): Node {
	const root: Node = { entity: null, start: 0, end: text.length, children: [] };
	const sorted = entities
		.filter((e) => Number.isSafeInteger(e.offset) && e.length > 0 && e.offset >= 0 && e.offset + e.length <= text.length)
		.slice()
		.sort((a, b) => a.offset - b.offset || b.length - a.length);
	const stack: Node[] = [root];
	for (const entity of sorted) {
		const node: Node = { entity, start: entity.offset, end: entity.offset + entity.length, children: [] };
		let parent = stack[stack.length - 1] ?? root;
		while (stack.length > 1 && parent.end <= node.start) {
			stack.pop();
			parent = stack[stack.length - 1] ?? root;
		}
		if (node.end > parent.end) continue;
		parent.children.push(node);
		stack.push(node);
	}
	return root;
}

/** Whether a link may be opened at all (ADR 0004 scheme allowlist, the app's own scheme included). */
export function isAllowedLink(url: string): boolean {
	return isAllowedUrl(url, APP_SCHEME);
}

export interface RichContext {
	readonly selfId: number;
	readonly selfUsername: string;
	/** Opens a link, asking first when it leaves the tenant's sites; `shown` is the text the message shows for it. */
	readonly openLink: (url: string, shown?: string) => void;
	/** A tapped mention of someone else opens their card (mention-entity.tsx); without it a mention is not a control. */
	readonly personCards?: boolean;
	/** The chat is synced with another app: an "@username" there names someone of that app (or nobody, in Zalo), not a Chat user, so it is no control and never you. */
	readonly noUsernames?: boolean;
	/** The synced chat whose "@username"s are looked up in its app (Telegram) when tapped (with personCards); a Zalo "@All" never is. */
	readonly bridgeMentions?: number;
	/** Searches the chat for a hashtag ("#tag"); without it a hashtag is not a control. */
	readonly searchHashtag?: (tag: string) => void;
}

function Spoiler({ children }: { children: ReactNode }) {
	"use no memo";
	const copy = useCopy();
	const [revealed, setRevealed] = useState(false);
	if (revealed) return <span className="spoiler revealed">{children}</span>;
	const reveal = (event: KeyboardEvent<HTMLSpanElement>) => {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			setRevealed(true);
		}
	};
	return (
		<span className="spoiler" role="button" tabIndex={0} aria-label={copy.message.spoiler} onClick={() => setRevealed(true)} onKeyDown={reveal}>
			{/* inert: links and buttons inside cannot be reached or pressed until it is revealed. */}
			<span aria-hidden="true" inert>
				{children}
			</span>
		</span>
	);
}

function MessageLink({ url, shown = "", ctx, children }: { url: string; shown?: string; ctx: RichContext; children: ReactNode }) {
	"use no memo";
	const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
		if (url.startsWith("mailto:")) return;
		event.preventDefault();
		ctx.openLink(url, shown);
	};
	return (
		<a href={url} target="_blank" rel="noopener noreferrer" onClick={onClick}>
			{children}
		</a>
	);
}

/** Copies code and says so. */
function useCopyCode(code: string): () => Promise<boolean> {
	"use no memo";
	const copy = useCopy();
	const { toasts } = useServices();
	return async () => {
		const ok = await copyText(code);
		toasts.show(ok ? copy.message.codeCopied : copy.common.failed);
		return ok;
	};
}

/** Code inside a line: a tap copies it. A <span>, not a <button>, so long code still wraps. */
function InlineCode({ code }: { code: string }) {
	"use no memo";
	const copy = useCopy();
	const copyCode = useCopyCode(code);
	return (
		<span
			className="tap"
			role="button"
			tabIndex={0}
			title={copy.message.copyCode}
			onClick={() => {
				// The end of a drag that selects text is no tap.
				if (window.getSelection()?.isCollapsed !== false) void copyCode();
			}}
			onKeyDown={(event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				void copyCode();
			}}
		>
			<code>{code}</code>
		</span>
	);
}

export function CodeBlock({ code, language }: { code: string; language: string }) {
	"use no memo";
	const copy = useCopy();
	const copyCode = useCopyCode(code);
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1600);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<div className="code-block">
			<button
				type="button"
				className="cb-head"
				aria-label={copied ? copy.message.codeCopied : copy.message.copyCode}
				onClick={() => void copyCode().then(setCopied)}
			>
				<span>{language || copy.message.copyCodeLabel}</span>
				<Icon name={copied ? "check" : "copy"} small />
			</button>
			<pre>
				<code>{code}</code>
			</pre>
		</div>
	);
}

/** Entities rendered as a link or a button; what they contain must not be another one. */
const CONTROL_TYPES: ReadonlySet<string> = new Set(["text_link", "url", "email", "mention", "hashtag"]);

/** `inControl`: inside a link or button, where nested entities show their text only (no nested controls). */
function renderInline(text: string, node: Node, ctx: RichContext, inControl: boolean): ReactNode[] {
	const out: ReactNode[] = [];
	let cursor = node.start;
	node.children.forEach((child, index) => {
		if (child.start > cursor) out.push(withEmoji(text.slice(cursor, child.start)));
		out.push(<RichNode key={`${child.start}-${index}`} text={text} node={child} ctx={ctx} inControl={inControl} />);
		cursor = child.end;
	});
	if (cursor < node.end) out.push(withEmoji(text.slice(cursor, node.end)));
	return out;
}

function RichNode({ text, node, ctx, inControl }: { text: string; node: Node; ctx: RichContext; inControl: boolean }) {
	const entity = node.entity;
	const inner = renderInline(text, node, ctx, inControl || (entity !== null && CONTROL_TYPES.has(entity.type)));
	const slice = text.slice(node.start, node.end);
	if (entity === null) return <>{inner}</>;
	if (inControl && CONTROL_TYPES.has(entity.type)) {
		return entity.type === "mention" || entity.type === "hashtag" ? <span className={entity.type}>{inner}</span> : <>{inner}</>;
	}
	switch (entity.type) {
		case "bold":
			return <b>{inner}</b>;
		case "italic":
			return <i>{inner}</i>;
		case "underline":
			return <u>{inner}</u>;
		case "strike":
			return <s>{inner}</s>;
		case "spoiler":
			return <Spoiler>{inner}</Spoiler>;
		case "code":
		case "pre":
			return inControl ? <code>{slice}</code> : <InlineCode code={slice} />;
		case "text_link":
			return entity.url !== undefined && isAllowedUrl(entity.url, APP_SCHEME) ? (
				<MessageLink url={entity.url} shown={slice} ctx={ctx}>
					{inner}
				</MessageLink>
			) : (
				<>{inner}</>
			);
		case "url": {
			const url = normalizeLinkUrl(slice, APP_SCHEME);
			return url === undefined ? <>{inner}</> : <MessageLink url={url} ctx={ctx}>{inner}</MessageLink>;
		}
		case "email":
			return isAllowedUrl(`mailto:${slice}`, APP_SCHEME) ? (
				<EmailEntity email={slice}>
					{inner}
				</EmailEntity>
			) : (
				<>{inner}</>
			);
		case "mention": {
			const me = ctx.noUsernames !== true && ctx.selfUsername !== "" && slice.toLowerCase() === `@${ctx.selfUsername.toLowerCase()}`;
			const className = me ? "mention me" : "mention";
			const bridgeChatId = ctx.noUsernames === true ? (ctx.bridgeMentions ?? 0) : 0;
			return ctx.personCards !== true || (ctx.noUsernames === true && bridgeChatId === 0) || me || !slice.startsWith("@") ? (
				<span className={className}>{inner}</span>
			) : (
				<MentionEntity target={bridgeChatId === 0 ? { username: slice.slice(1) } : { username: slice.slice(1), bridgeChatId }} shown={slice} className={className}>
					{inner}
				</MentionEntity>
			);
		}
		case "mention_all":
			// Every member of the group: no one card to open.
			return <span className="mention">{inner}</span>;
		case "mention_name": {
			const userId = entity.userId ?? 0;
			return ctx.personCards !== true || userId === 0 || userId === ctx.selfId ? (
				<span className={userId === ctx.selfId ? "mention me" : "mention"}>{inner}</span>
			) : (
				<MentionEntity target={{ userId }} shown={slice} className="mention">
					{inner}
				</MentionEntity>
			);
		}
		case "hashtag": {
			const search = ctx.searchHashtag;
			return search === undefined ? (
				<span className="hashtag">{inner}</span>
			) : (
				<HashtagButton tag={slice} onSearch={search}>
					{inner}
				</HashtagButton>
			);
		}
		case "bot_command":
			return <span className="hashtag">{inner}</span>;
		case "unknown":
			return <>{inner}</>;
	}
}

function HashtagButton({ tag, onSearch, children }: { tag: string; onSearch: (tag: string) => void; children: ReactNode }) {
	const copy = useCopy();
	return (
		<button type="button" className="hashtag entity" title={copy.message.searchHashtag(tag)} onClick={() => onSearch(tag)}>
			{children}
		</button>
	);
}

/** True when the text mentions the reader (@username or a name mention), as the server counts mentions. */
export function mentionsSelf(text: string, entities: readonly MessageEntity[], selfId: number, selfUsername: string): boolean {
	return mentionsUser(text, entities, selfId, selfUsername);
}

/**
 * The username an "@username" must spell to mention you in a chat: none in a chat synced
 * with another app (`externalApp`), where it names someone of that app; there only a
 * mention by id (the bridge resolves the other app's own) points at you.
 */
export function ownUsernameIn(externalApp: string | undefined, selfUsername: string): string {
	return externalApp === undefined ? selfUsername : "";
}

interface RichTextProps {
	text: string;
	entities: readonly MessageEntity[];
	ctx: RichContext;
	/** Appended to the last paragraph (the time stamp). */
	tail?: ReactNode;
}

/**
 * Paragraphs and code blocks of a message. Top-level `pre` entities become
 * code blocks with a copy button; everything else stays inline.
 */
export function RichText({ text, entities, ctx, tail }: RichTextProps) {
	const find = useDetector();
	const root = entityTree(text, withDetectedEntities(text, entities, find));
	const blocks: ReactNode[] = [];
	let inline: ReactNode[] = [];
	let cursor = 0;
	const flush = (last: boolean) => {
		// Line breaks alone between or after code blocks would show as an empty line.
		const blank = inline.every((part) => typeof part === "string" && part.trim() === "");
		if (blank) inline = [];
		if (inline.length === 0 && (!last || tail === undefined)) return;
		blocks.push(
			<p key={`p${blocks.length}`}>
				{inline}
				{last ? tail : null}
			</p>,
		);
		inline = [];
	};
	root.children.forEach((child, index) => {
		if (child.start > cursor) inline.push(withEmoji(text.slice(cursor, child.start)));
		if (child.entity?.type === "pre") {
			flush(false);
			blocks.push(
				<CodeBlock
					key={`c${child.start}`}
					code={text.slice(child.start, child.end).replace(/^\n+|\n+$/g, "")}
					language={child.entity.language ?? ""}
				/>,
			);
		} else {
			inline.push(<RichNode key={`${child.start}-${index}`} text={text} node={child} ctx={ctx} inControl={false} />);
		}
		cursor = child.end;
		// The line break after a block only ends it.
		if (child.entity?.type === "pre" && text[cursor] === "\n") cursor++;
	});
	if (cursor < text.length) inline.push(withEmoji(text.slice(cursor)));
	flush(true);
	return <>{blocks}</>;
}

/** A link to a page of this app: its path, query and fragment; null for another origin or a malformed URL. */
export function inAppPath(url: string, origin: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	return parsed.origin === origin ? parsed.pathname + parsed.search + parsed.hash : null;
}

/** A bot link of this app (/b/<username>?start=…): its path and query, opened in place; null otherwise. */
export function inAppBotLink(url: string, origin: string): string | null {
	const path = inAppPath(url, origin);
	if (path === null) return null;
	const parsed = new URL(path, origin);
	return matchRoute(parsed.pathname)?.name === "bot" ? parsed.pathname + parsed.search : null;
}

/** Link opening with the trusted-host rule; `ask` shows the confirmation. Bot links of this app open in place. */
export function linkOpener(ask: (url: string, shown: string) => void): (url: string, shown?: string) => void {
	return (url, shown = "") => {
		if (!isAllowedUrl(url, APP_SCHEME)) return;
		const botLink = inAppBotLink(url, serverOrigin());
		if (botLink !== null) {
			navigate(botLink);
			return;
		}
		if (url.startsWith("mailto:") || isTrustedHost(hostOf(url), serverHost())) {
			window.open(url, "_blank", "noopener,noreferrer");
			return;
		}
		ask(url, shown);
	};
}

/**
 * Link opening without a click of its own, such as a URL in a bot's answer
 * that arrives after the request: by then the browser may block a new tab,
 * so this app's own pages open in place; other links go to `open`.
 */
export function laterLinkOpener(open: (url: string) => void): (url: string) => void {
	return (url) => {
		const local = isAllowedUrl(url, APP_SCHEME) ? inAppPath(url, serverOrigin()) : null;
		if (local !== null) navigate(local);
		else open(url);
	};
}
