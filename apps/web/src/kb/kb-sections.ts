// A document cut into its passages exactly as the server cuts it
// (server/internal/kb/search_sections.go), so a search hit's #anchor, a
// citation and the table of contents all land on the same passage: one
// passage per ## or ### heading (never inside a fenced code block), its
// anchor the heading as a slug made unique within the document; the text
// before the first heading is the overview. A `#` line is the title, not
// text. The server cuts a long passage into parts anchored <anchor>--2,
// <anchor>--3; the reader shows the passage whole, so those land on it.

export interface Section {
	/** "" for the overview. */
	readonly heading: string;
	/** 2 or 3; 0 for the overview. */
	readonly depth: number;
	readonly anchor: string;
	/** The section's text without its heading line. */
	readonly body: string;
}

export const OVERVIEW_ANCHOR: Readonly<Record<string, string>> = { vi: "tong-quan", en: "overview" };
const MAX_ANCHOR_CHARS = 80;

const SLUG_DROP = /[`*_[\]()]/g;
const SLUG_NON_WORD = /[^a-z0-9]+/g;
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;
const HEADING_LINE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const MD_ESCAPE = /\\([\\`*_{}[\]()#+\-.!])/g;

/** "Bước 2 — Gửi ARP Request" → "buoc-2-gui-arp-request", as the server's slugify. */
export function slugify(text: string): string {
	let s = text
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[đĐ]/g, "d")
		.toLowerCase();
	s = s.replace(SLUG_DROP, "").replace(SLUG_NON_WORD, "-").replace(/^-+|-+$/g, "");
	if (s.length > MAX_ANCHOR_CHARS) s = s.slice(0, MAX_ANCHOR_CHARS);
	return s.replace(/-+$/, "");
}

export function overviewAnchor(lang: string): string {
	return OVERVIEW_ANCHOR[lang] ?? OVERVIEW_ANCHOR.vi ?? "tong-quan";
}

export function splitSections(markdown: string, lang: string): Section[] {
	const overview = overviewAnchor(lang);
	const used = new Map<string, number>([[overview, 1]]);
	const taken = new Set<string>([overview]);
	const unique = (base: string): string => {
		const seen = used.get(base) ?? 0;
		used.set(base, seen + 1);
		let n = seen + 1;
		let candidate = seen > 0 ? `${base}-${n}` : base;
		while (taken.has(candidate)) {
			n += 1;
			candidate = `${base}-${n}`;
		}
		taken.add(candidate);
		return candidate;
	};
	const out: Section[] = [];
	let current = { heading: "", depth: 0, anchor: overview };
	let lines: string[] = [];
	const flush = () => {
		const body = lines.join("\n").trim();
		if (body === "" && current.heading === "") return;
		out.push({ ...current, body });
	};
	let fence = "";
	const text = markdown.replace(/\r\n?/g, "\n");
	for (const line of text.split("\n")) {
		const marker = FENCE_LINE.exec(line)?.[1];
		if (marker !== undefined) {
			if (fence === "") fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
			lines.push(line);
			continue;
		}
		if (fence === "") {
			const heading = HEADING_LINE.exec(line);
			if (heading !== null) {
				const hashes = heading[1] ?? "";
				if (hashes.length === 1) continue;
				flush();
				const title = (heading[2] ?? "").replace(MD_ESCAPE, "$1");
				const base = slugify(title);
				current = { heading: title, depth: hashes.length, anchor: unique(base === "" ? "muc" : base) };
				lines = [];
				continue;
			}
		}
		lines.push(line);
	}
	flush();
	return out;
}

/** The passage an anchor names: a part's anchor (<anchor>--2) names its whole passage. */
export function passageAnchor(anchor: string): string {
	return anchor.replace(/--\d+$/, "");
}
