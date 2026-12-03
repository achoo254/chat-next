/**
 * PDFs of the machine in the tunelo browser. Chrome without a window shows no PDF (it drops the
 * navigation), so a device's PDF opens in a viewer of tunelo's own: pdf.js on a page of an address
 * that exists nowhere (https://tunelo-pdf.invalid/<ticket>/<name>.pdf), which tunelo answers itself
 * on the tabs it watches (Fetch interception). Each opened file gets a random ticket, kept in memory
 * only, so no page can name another file of the disk, and the file is checked again when it is read.
 * Devices are told the PDF's own file: address, so they show its real path.
 */
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export const PDF_HOST = "tunelo-pdf.invalid";
const ORIGIN = `https://${PDF_HOST}`;
/** The addresses the viewer answers, as a Fetch pattern. */
export const PDF_PATTERN = `${ORIGIN}/*`;
/** Tickets kept; the oldest goes first. */
const MAX_TICKETS = 50;
/** A larger PDF is not opened: it would pass through the DevTools connection whole. */
export const MAX_PDF_BYTES = 64 * 1024 * 1024;
const ASSETS = "_";

export interface PdfAssets {
	lib: Uint8Array;
	worker: Uint8Array;
}

export interface PdfResponse {
	status: number;
	type: string;
	body: Uint8Array;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status: number, title: string, body: string): PdfResponse {
	const html = `<!doctype html><html lang="vi"><meta charset="utf-8"><title>${escapeHtml(title)}</title>${body}`;
	return { status, type: "text/html; charset=utf-8", body: new TextEncoder().encode(html) };
}

const STYLE = `<style>
html,body{margin:0;background:#525659;color:#eee;font:14px system-ui,sans-serif}
#pages{display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px}
.page{background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.5)}
canvas{display:block;width:100%;height:100%}
#msg{padding:32px;text-align:center}
</style>`;

// Pages are laid out at once and drawn when they come near the screen, so a long PDF opens fast.
const SCRIPT = `<script type="module">
import * as pdfjs from "/${ASSETS}/pdf.min.mjs";
pdfjs.GlobalWorkerOptions.workerSrc = "/${ASSETS}/pdf.worker.min.mjs";
const box = document.getElementById("pages");
const msg = document.getElementById("msg");
try {
	const doc = await pdfjs.getDocument({ url: "file", isEvalSupported: false }).promise;
	msg.remove();
	const width = Math.max(200, Math.min(box.clientWidth - 24, 1100));
	const draw = async (div) => {
		const page = await doc.getPage(Number(div.dataset.n));
		const viewport = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * (window.devicePixelRatio || 1) });
		const canvas = document.createElement("canvas");
		canvas.width = Math.floor(viewport.width);
		canvas.height = Math.floor(viewport.height);
		div.append(canvas);
		await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
		// Chrome without a window sends the device no new picture when only a canvas changed: a
		// passing change of the page makes it draw one.
		div.style.opacity = "0.99";
		setTimeout(() => { div.style.opacity = ""; }, 120);
	};
	const near = new IntersectionObserver((entries) => {
		for (const e of entries) if (e.isIntersecting) { near.unobserve(e.target); draw(e.target).catch(() => undefined); }
	}, { rootMargin: "100% 0px" });
	for (let n = 1; n <= doc.numPages; n++) {
		const vp = (await doc.getPage(n)).getViewport({ scale: 1 });
		const div = document.createElement("div");
		div.className = "page";
		div.dataset.n = String(n);
		div.style.width = width + "px";
		div.style.height = Math.round((width * vp.height) / vp.width) + "px";
		box.append(div);
		near.observe(div);
	}
} catch (err) {
	msg.textContent = "Không mở được PDF này: " + (err && err.message ? err.message : String(err));
}
</script>`;

export class PdfViewer {
	/** Ticket → the file's path. */
	private readonly tickets = new Map<string, string>();
	private assets: Promise<PdfAssets> | undefined;

	constructor(private readonly load: () => Promise<PdfAssets>) {}

	/** Whether an address is one the viewer answers. */
	owns(url: string): boolean {
		return url.startsWith(`${ORIGIN}/`);
	}

	/** The file: address of the PDF a viewer's address shows; undefined for any other address. */
	fileUrl(url: string): string | undefined {
		if (!this.owns(url)) return undefined;
		const path = this.tickets.get(url.slice(ORIGIN.length + 1).split("/")[0] ?? "");
		return path === undefined ? undefined : pathToFileURL(path).href;
	}

	/** The viewer's address for a PDF of the machine (already checked to be a file). */
	open(path: string): string {
		const ticket = randomBytes(16).toString("hex");
		this.tickets.set(ticket, path);
		for (const old of this.tickets.keys()) {
			if (this.tickets.size <= MAX_TICKETS) break;
			this.tickets.delete(old);
		}
		return `${ORIGIN}/${ticket}/${encodeURIComponent(basename(path))}`;
	}

	/** The answer to a request of the viewer's address. */
	async respond(url: string): Promise<PdfResponse> {
		let parts: string[];
		try {
			parts = new URL(url).pathname.split("/").slice(1);
		} catch {
			return page(400, "PDF", "");
		}
		const [first = "", second = ""] = parts;
		if (first === ASSETS) {
			const assets = await (this.assets ??= this.load().catch((err: unknown) => {
				this.assets = undefined;
				throw err;
			}));
			if (second === "pdf.min.mjs") return { status: 200, type: "text/javascript", body: assets.lib };
			if (second === "pdf.worker.min.mjs") return { status: 200, type: "text/javascript", body: assets.worker };
			return page(404, "PDF", "");
		}
		const path = this.tickets.get(first);
		if (!path) return page(404, "PDF", `${STYLE}<p id="msg">PDF này không còn mở. Gõ lại đường dẫn của nó trên thanh địa chỉ.</p>`);
		const name = basename(path);
		if (second !== "file") return page(200, name, `${STYLE}<div id="pages"></div><p id="msg">…</p>${SCRIPT}`);
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) return page(404, name, "");
		if (info.size > MAX_PDF_BYTES) return page(413, name, "");
		return { status: 200, type: "application/pdf", body: await readFile(path) };
	}
}
