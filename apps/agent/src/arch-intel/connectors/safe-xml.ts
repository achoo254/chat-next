/**
 * A small XML reader for feeds (RSS 2.0, Atom), written so that a feed can
 * never make it expand anything: a document type declaration (where entities
 * are declared, the root of "billion laughs" and external entities) refuses
 * the whole document, and only the five predefined entities and numeric
 * character references are read back. Elements, attributes, text and CDATA
 * are kept; comments and processing instructions are skipped. Depth and node
 * count are capped, so a hostile feed costs at most a bounded walk.
 */

export const XML_MAX_DEPTH = 64;
export const XML_MAX_NODES = 50_000;

export interface XmlElement {
	/** The name as written, prefix included (`atom:link`). */
	name: string;
	/** The name without its prefix, lower case (`link`). */
	local: string;
	attrs: Record<string, string>;
	children: (XmlElement | string)[];
}

export class XmlRefused extends Error {
	constructor(readonly why: "doctype" | "too_deep" | "too_large" | "malformed") {
		super(`feed refused: ${why}`);
		this.name = "XmlRefused";
	}
}

const PREDEFINED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The predefined entities and character references read back; any other `&name;` stays as written (never expanded). */
export function xmlUnescape(text: string): string {
	return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (whole, name: string) => {
		if (name.startsWith("#")) {
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return PREDEFINED[name] ?? whole;
	});
}

const NAME = /^[A-Za-z_][\w.:-]*/;
/** Longest inside of a tag whose attributes are read; a longer one keeps its name only. */
export const XML_MAX_TAG_ATTRS = 8 * 1024;

const isNameStart = (c: string): boolean => /[A-Za-z_]/.test(c);
const isNameChar = (c: string): boolean => /[\w.:-]/.test(c);
const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

/**
 * The attributes of a tag's inside (after its name), read in one pass: `name="value"`, `name='value'` and, as
 * HTML allows, `name=value`; values raw (not unescaped). An inside longer than XML_MAX_TAG_ATTRS gives none.
 */
export function attributesOf(inner: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (inner.length > XML_MAX_TAG_ATTRS) return out;
	let i = 0;
	const n = inner.length;
	while (i < n) {
		const c = inner[i] ?? "";
		if (!isNameStart(c)) {
			i++;
			continue;
		}
		const start = i;
		while (i < n && isNameChar(inner[i] ?? "")) i++;
		const name = inner.slice(start, i);
		while (i < n && isSpace(inner[i] ?? "")) i++;
		if (inner[i] !== "=") continue;
		i++;
		while (i < n && isSpace(inner[i] ?? "")) i++;
		const q = inner[i];
		let value: string;
		if (q === '"' || q === "'") {
			const end = inner.indexOf(q, i + 1);
			value = inner.slice(i + 1, end < 0 ? n : end);
			i = end < 0 ? n : end + 1;
		} else {
			const from = i;
			while (i < n && !isSpace(inner[i] ?? "") && inner[i] !== ">") i++;
			value = inner.slice(from, i);
		}
		if (!(name in out)) out[name] = value;
	}
	return out;
}

function localOf(name: string): string {
	return (name.split(":").at(-1) ?? name).toLowerCase();
}

/** Parses `text` into its root element; throws XmlRefused for a DOCTYPE, too deep or large a tree, or no root. */
export function parseXml(text: string): XmlElement {
	const root: XmlElement = { name: "#document", local: "#document", attrs: {}, children: [] };
	const stack: XmlElement[] = [root];
	let nodes = 0;
	let i = 0;
	const top = (): XmlElement => stack[stack.length - 1] ?? root;
	const addText = (t: string) => {
		if (t === "") return;
		if (++nodes > XML_MAX_NODES) throw new XmlRefused("too_large");
		top().children.push(t);
	};
	while (i < text.length) {
		const lt = text.indexOf("<", i);
		if (lt < 0) {
			addText(xmlUnescape(text.slice(i)));
			break;
		}
		if (lt > i) addText(xmlUnescape(text.slice(i, lt)));
		if (text.startsWith("<!--", lt)) {
			const end = text.indexOf("-->", lt + 4);
			i = end < 0 ? text.length : end + 3;
		} else if (text.startsWith("<![CDATA[", lt)) {
			const end = text.indexOf("]]>", lt + 9);
			addText(text.slice(lt + 9, end < 0 ? text.length : end));
			i = end < 0 ? text.length : end + 3;
		} else if (text.startsWith("<?", lt)) {
			const end = text.indexOf("?>", lt + 2);
			i = end < 0 ? text.length : end + 2;
		} else if (text.startsWith("<!", lt)) {
			// A document type or entity declaration (or any other): refused, so nothing is ever expanded.
			throw new XmlRefused("doctype");
		} else if (text.startsWith("</", lt)) {
			const end = text.indexOf(">", lt + 2);
			const name = text.slice(lt + 2, end < 0 ? text.length : end).trim();
			// Closes the nearest open element of that name (and any left open inside it).
			for (let k = stack.length - 1; k > 0; k--) {
				if (stack[k]?.name === name) {
					stack.length = k;
					break;
				}
			}
			i = end < 0 ? text.length : end + 1;
		} else {
			const end = tagEnd(text, lt + 1);
			if (end < 0) break;
			const inner = text.slice(lt + 1, end);
			const name = NAME.exec(inner)?.[0];
			i = end + 1;
			if (name === undefined) {
				addText(xmlUnescape(text.slice(lt, end + 1)));
				continue;
			}
			const selfClosing = inner.endsWith("/");
			const attrs = Object.fromEntries(Object.entries(attributesOf(inner.slice(name.length))).map(([k, v]) => [k, xmlUnescape(v)]));
			if (++nodes > XML_MAX_NODES) throw new XmlRefused("too_large");
			const el: XmlElement = { name, local: localOf(name), attrs, children: [] };
			top().children.push(el);
			if (!selfClosing) {
				if (stack.length > XML_MAX_DEPTH) throw new XmlRefused("too_deep");
				stack.push(el);
			}
		}
	}
	const first = root.children.find((c): c is XmlElement => typeof c !== "string");
	if (first === undefined) throw new XmlRefused("malformed");
	return first;
}

/** Where a tag opened at `from` ends (its `>`), quotes respected; -1 when it never does. */
function tagEnd(text: string, from: number): number {
	let quote = "";
	for (let k = from; k < text.length; k++) {
		const c = text[k];
		if (quote !== "") {
			if (c === quote) quote = "";
		} else if (c === '"' || c === "'") quote = c;
		else if (c === ">") return k;
	}
	return -1;
}

/** The child elements of `el`, those of a local name only when given. */
export function childrenOf(el: XmlElement, local?: string): XmlElement[] {
	return el.children.filter((c): c is XmlElement => typeof c !== "string" && (local === undefined || c.local === local));
}

export function childOf(el: XmlElement, local: string): XmlElement | undefined {
	return childrenOf(el, local)[0];
}

/** Every text inside `el`, in order. */
export function textOf(el: XmlElement | undefined): string {
	if (el === undefined) return "";
	return el.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");
}
