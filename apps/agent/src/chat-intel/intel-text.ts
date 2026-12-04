/**
 * What the intel reader makes of one message before anything is weighed or
 * kept: text only (a file is dropped), links made unclickable, the CVE ids,
 * hosts and addresses it names, the entities it talks about, whether it
 * points at a primary source, and whether it looks like the owner's own data
 * leaking. Pure functions: nothing here reads Chat, the watchlist file or Jev.
 */
import type { Named } from "./intel-watchlist.ts";

/** Longest text kept of a message. */
export const INTEL_TEXT_MAX = 1_500;

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const CVE_RE = /\bCVE-\d{4}-\d{4,7}\b/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const HOST_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

/** Hosts whose pages are the report itself, not a retelling of it (vendors' security teams, CERTs, vulnerability databases). */
const PRIMARY_SOURCES = [
	"microsoft.com",
	"crowdstrike.com",
	"cisa.gov",
	"us-cert.gov",
	"cert.gov.vn",
	"vncert.gov.vn",
	"ncsc.gov.uk",
	"cert.europa.eu",
	"mandiant.com",
	"cloud.google.com",
	"blog.google",
	"unit42.paloaltonetworks.com",
	"talosintelligence.com",
	"research.checkpoint.com",
	"securelist.com",
	"nvd.nist.gov",
	"cve.org",
	"cve.mitre.org",
	"kb.cert.org",
	"github.com/advisories",
	"msrc.microsoft.com",
	"aws.amazon.com/security",
];

/** Words that make a text about the owner's own names a possible leak or compromise. */
const LEAK_RE = /(rò rỉ|rò rì|lộ dữ liệu|bị lộ|leak|breach|dump|combo ?list|stealer|database for sale|bán dữ liệu|ransom|compromis|bị xâm nhập|bị hack|đã bị tấn công)/i;

export interface IntelText {
	/** Sanitised and defanged, cut to INTEL_TEXT_MAX. */
	text: string;
	cves: string[];
	named: Named;
	/** Hosts of the links, as written (lower case). */
	linkHosts: string[];
	entities: string[];
}

/** Control characters out, text in NFC, runs of blank lines folded. */
function clean(text: string): string {
	return text
		.normalize("NFC")
		.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
		.replace(/\t/g, " ")
		.replace(/[ ]{2,}/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** A link no click opens: `https://a.b/c` becomes `hxxps://a[.]b/c`. */
export function defang(text: string): string {
	return text.replace(URL_RE, (url) => url.replace(/^http/i, "hxxp").replace(/\./g, "[.]"));
}

function unique<T>(items: readonly T[]): T[] {
	return [...new Set(items)];
}

const ENTITY_STOP = new Set(["CVE", "HTTP", "HTTPS", "URL", "VPN", "DNS", "CEO", "API", "SQL", "PDF", "USA", "FBI", "NATO", "RCE", "XSS", "SMS", "OTP", "IOC", "IOCS", "TTP", "TTPS", "MFA", "ZERO", "DAY"]);
const ACTOR_SUFFIX = "Panda|Bear|Spider|Typhoon|Blizzard|Sandstorm|Chollima|Kitten|Tiger|Leopard|Dragon|Sleet|Tempest|Hail|Rain|Cyclone";

/** The names a text is about: group labels (Storm-0940), two-word actors (Vapor Panda), CamelCase products (ConnectWise) and ALL-CAPS tools (ARTEX), without the usual acronyms. */
export function entitiesOf(text: string): string[] {
	const found: string[] = [];
	const add = (re: RegExp) => {
		for (const m of text.matchAll(re)) found.push(m[0]);
	};
	add(/\b(?:Storm|UNC|APT|TA|FIN|DEV)-?\d{2,4}\b/g);
	add(new RegExp(`\\b[A-Z][a-z]+ (?:${ACTOR_SUFFIX})\\b`, "g"));
	add(/\b[A-Z][a-z]+[A-Z][A-Za-z]*\b/g);
	add(/\b[A-Z]{4,}[A-Z0-9]*\b/g);
	return unique(found.filter((e) => !ENTITY_STOP.has(e.toUpperCase()))).slice(0, 20);
}

/** What one message carries, ready for the pipeline. Text only: the caller never passes a file's name. */
export function readText(raw: string): IntelText {
	const cleaned = clean(raw);
	const cves = unique([...cleaned.matchAll(CVE_RE)].map((m) => m[0].toUpperCase())).sort();
	const linkHosts: string[] = [];
	for (const m of cleaned.matchAll(URL_RE)) {
		try {
			linkHosts.push(new URL(m[0]).hostname.toLowerCase());
		} catch {
			// A broken link names no host.
		}
	}
	const ips = unique([...cleaned.matchAll(IPV4_RE)].map((m) => m[0]));
	const hosts = unique([...linkHosts, ...[...cleaned.matchAll(HOST_RE)].map((m) => m[0].toLowerCase())]);
	const cut = [...defang(cleaned)];
	const text = cut.length > INTEL_TEXT_MAX ? `${cut.slice(0, INTEL_TEXT_MAX - 1).join("")}…` : cut.join("");
	return { text, cves, named: { hosts, ips }, linkHosts: unique(linkHosts), entities: entitiesOf(cleaned) };
}

/** Whether a link of the text goes to a primary source (the host, or a subdomain of it, or the path under github.com/advisories and the like). */
export function pointsAtPrimarySource(raw: string): boolean {
	for (const m of raw.matchAll(URL_RE)) {
		let url: URL;
		try {
			url = new URL(m[0]);
		} catch {
			continue;
		}
		const host = url.hostname.toLowerCase();
		const path = `${host}${url.pathname}`.toLowerCase();
		if (PRIMARY_SOURCES.some((s) => (s.includes("/") ? path.startsWith(s) : host === s || host.endsWith(`.${s}`)))) return true;
	}
	return false;
}

/** The text talks of leaks, breaches or a compromise (a pattern; the caller decides what it means with the watchlist). */
export function looksLikeLeak(text: string): boolean {
	return LEAK_RE.test(text);
}
