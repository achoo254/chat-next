// Domains the tunelo browser opens at an address of the owner's choosing
// instead of asking DNS (`tunelo config hosts`), for a site whose DNS is not
// set yet. Only tunelo's own browser profile sees them: nothing of the
// machine's DNS or hosts file changes. The browser takes them on its command
// line, so a change applies at its next start.
//
// A certificate no public authority signed is accepted by its public key
// only (`--ignore-certificate-errors-spki-list`), never by turning the check
// off. Chrome matches that key for any site, not just this one; the command
// says so before the owner agrees.
//
// Entries are checked again when read: they become browser flags, where a
// comma would start another rule.
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { connect } from "node:tls";
import { withFileLock, writePrivateFile } from "@tunelo/client";
import { z } from "zod";

export const BROWSER_HOSTS_FILE = "browser-hosts.json";
const PROBE_TIMEOUT_MS = 10_000;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

const entrySchema = z.object({
	host: z.string().regex(DOMAIN),
	ip: z.string().refine((ip) => isPlainIp(ip)),
	/** SHA-256 of the accepted certificate's public key (base64), when no authority vouches for it. */
	certKey: z
		.string()
		.regex(/^[A-Za-z0-9+/]{43}=$/)
		.optional(),
});
const fileSchema = z.object({ hosts: z.array(entrySchema) });

export type BrowserHost = z.infer<typeof entrySchema>;

/** An address without a zone (`fe80::1%en0`), which a browser rule cannot hold. */
function isPlainIp(ip: string): boolean {
	return isIP(ip) !== 0 && !ip.includes("%");
}

/** A domain as the browser compares it (lower case, punycode); throws when it is not one. */
export function parseHost(input: string): string {
	let host = "";
	try {
		// Only a bare name: a URL, a port or a path would be dropped silently otherwise.
		if (!/[\s/:@?#\\]/.test(input)) host = new URL(`http://${input}`).hostname.replace(/\.$/, "");
	} catch {
		// said below
	}
	if (isIP(host) !== 0 || !DOMAIN.test(host)) throw new Error(`${input} is not a domain name (give one like mail.example.com, without https:// or a port)`);
	return host;
}

export function parseIp(input: string): string {
	if (!isPlainIp(input)) throw new Error(`${input} is not an IP address`);
	return input;
}

/** The domains kept in the config folder; none when the file is missing or not valid. */
export class BrowserHosts {
	private readonly file: string;

	constructor(dir: string) {
		this.file = join(dir, BROWSER_HOSTS_FILE);
	}

	list(): BrowserHost[] {
		try {
			return fileSchema.parse(JSON.parse(readFileSync(this.file, "utf8"))).hosts;
		} catch {
			return [];
		}
	}

	/** Adds a domain, or replaces what it had. */
	async put(entry: BrowserHost): Promise<void> {
		await this.change((hosts) => [...hosts.filter((h) => h.host !== entry.host), entry]);
	}

	/** True when the domain was there. */
	async remove(host: string): Promise<boolean> {
		let found = false;
		await this.change((hosts) => {
			found = hosts.some((h) => h.host === host);
			return hosts.filter((h) => h.host !== host);
		});
		return found;
	}

	private async change(next: (hosts: BrowserHost[]) => BrowserHost[]): Promise<void> {
		await withFileLock(`${this.file}.lock`, async () => {
			writePrivateFile(this.file, `${JSON.stringify(fileSchema.parse({ hosts: next(this.list()) }), null, 2)}\n`);
		});
	}
}

/** The browser flags of these domains. */
export function browserHostArgs(hosts: readonly BrowserHost[]): string[] {
	const rules = hosts.map(({ host, ip }) => `MAP ${host} ${isIP(ip) === 6 ? `[${ip}]` : ip}`);
	const keys = [...new Set(hosts.flatMap((h) => h.certKey ?? []))];
	return [
		...(rules.length > 0 ? [`--host-resolver-rules=${rules.join(",")}`] : []),
		...(keys.length > 0 ? [`--ignore-certificate-errors-spki-list=${keys.join(",")}`] : []),
	];
}

/** What answers HTTPS for a domain at an address. */
export type SiteCertificate =
	| { state: "none"; reason: string }
	| { state: "trusted" }
	| { state: "untrusted"; reason: string; certKey: string; subject: string; issuer: string; validTo: string };

/** Asks the address for the domain's certificate (nothing is requested from the site). */
export function readCertificate(host: string, ip: string, port = 443): Promise<SiteCertificate> {
	return new Promise((resolve) => {
		const socket = connect({ host: ip, port, servername: host, rejectUnauthorized: false });
		const finish = (result: SiteCertificate) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => finish({ state: "none", reason: "no answer" }), PROBE_TIMEOUT_MS);
		socket.on("error", (err) => finish({ state: "none", reason: err.message }));
		socket.once("secureConnect", () => {
			if (socket.authorized) return finish({ state: "trusted" });
			try {
				const cert = new X509Certificate(socket.getPeerCertificate().raw);
				finish({
					state: "untrusted",
					reason: String(socket.authorizationError),
					certKey: createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64"),
					subject: oneLine(cert.subject),
					issuer: oneLine(cert.issuer),
					validTo: cert.validTo,
				});
			} catch (err) {
				finish({ state: "none", reason: (err as Error).message });
			}
		});
	});
}

/** A certificate's name for the terminal: the server chose it, so no control characters. */
function oneLine(name: string): string {
	return name.replace(/[\p{Cc}\p{Cf}]+/gu, ", ").slice(0, 200);
}
