// The share site's Office viewer, run in a sandboxed frame of the viewer host (origin null, CSP of
// server/internal/kb/share/viewer.go). It reads its settings from <meta name="kb-view">, fetches the one file
// its ticket allows (the version shown, rewritten to what the file shows), and draws it with Silurus on
// canvas: links off, resource limits on, nothing kept. It talks to no page and loads nothing else.
const settings = JSON.parse(document.querySelector('meta[name="kb-view"]').getAttribute("content"));
const base = new URL("./", import.meta.url).href;
const root = document.getElementById("v");
Object.assign(document.body.style, { margin: "0", font: "15px system-ui, sans-serif", background: "#f4f4f5" });
Object.assign(root.style, { position: "fixed", inset: "0", overflow: "auto" });

/** Shows a short message in place of the file. */
function say(text) {
	root.replaceChildren();
	const p = document.createElement("p");
	p.textContent = text;
	Object.assign(p.style, { margin: "24px", color: "#3f3f46" });
	root.append(p);
}

/** Zoom buttons for the scrolled viewers (Excel has its own slider). */
function zoomBar(viewer) {
	const bar = document.createElement("div");
	Object.assign(bar.style, { position: "fixed", right: "12px", bottom: "12px", display: "flex", gap: "8px", zIndex: "1" });
	for (const [label, act] of [[settings.text.zoomOut, () => viewer.zoomOut()], [settings.text.zoomIn, () => viewer.zoomIn()]]) {
		const b = document.createElement("button");
		b.type = "button";
		b.textContent = label === settings.text.zoomIn ? "+" : "−";
		b.setAttribute("aria-label", label);
		b.title = label;
		Object.assign(b.style, { width: "44px", height: "44px", borderRadius: "22px", border: "1px solid #d4d4d8", background: "#fff", fontSize: "22px", cursor: "pointer" });
		b.addEventListener("click", () => void act());
		bar.append(b);
	}
	document.body.append(bar);
}

const limits = { maxArchiveEntryBytes: 64 << 20, maxTotalInflatedBytes: 128 << 20, maxArchiveEntries: 2048 };

try {
	const res = await fetch(settings.file, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
	if (res.status === 403 || res.status === 404 || res.status === 410) {
		say(settings.text.expired);
	} else if (!res.ok) {
		say(settings.text.failed);
	} else {
		const buf = await res.arrayBuffer();
		const failed = (e) => { console.warn("kb-view:", e); say(settings.text.failed); };
		if (settings.kind === "docx") {
			const { DocxScrollViewer } = await import("@silurus/ooxml/docx");
			const viewer = new DocxScrollViewer(root, { wasmUrl: `${base}docx_parser_bg.wasm`, enableHyperlinks: false, comments: false, enableZoom: true, resourceLimits: limits, onError: failed });
			await viewer.load(buf);
			zoomBar(viewer);
		} else if (settings.kind === "pptx") {
			const { PptxScrollViewer } = await import("@silurus/ooxml/pptx");
			const viewer = new PptxScrollViewer(root, { wasmUrl: `${base}pptx_parser_bg.wasm`, enableHyperlinks: false, resourceLimits: limits, onError: failed });
			await viewer.load(buf);
			zoomBar(viewer);
		} else if (settings.kind === "xlsx") {
			const { XlsxViewer } = await import("@silurus/ooxml/xlsx");
			const viewer = new XlsxViewer(root, { wasmUrl: `${base}xlsx_parser_bg.wasm`, enableHyperlinks: false, showZoomSlider: true, resourceLimits: limits, onError: failed });
			await viewer.load(buf);
		} else {
			failed();
		}
	}
} catch (e) {
	console.warn("kb-view:", e);
	say(settings.text.failed);
}
