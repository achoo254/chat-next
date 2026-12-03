// Builds dist/, the Office viewer the server embeds (server/internal/kb/share/viewer.go serves it under /a/ of the
// viewer host), from src/ and the pinned @silurus/ooxml of pnpm-lock.yaml. Deterministic: CI builds it again and
// dist/ must be byte-identical to the committed one, so what was reviewed is what runs.
//
// The frame runs in an opaque origin (sandbox without allow-same-origin), where Chromium starts a classic blob:
// worker but not a module one. Silurus's workers have no static import, only a prelude that revokes their own
// URL through import.meta.url: every Silurus file, bundled or copied, gets that prelude and its Worker
// constructors made classic. The build fails when the patch no longer applies, rather than ship a viewer that
// cannot start its workers.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "dist");
const silurus = path.dirname(fileURLToPath(import.meta.resolve("@silurus/ooxml/docx")));

let preludes = 0;
let workers = 0;
/** A Silurus source as it must run in an opaque origin. */
function classic(text) {
	return text
		.replace(/URL\.revokeObjectURL\(import\.meta\.url\);/g, () => (preludes++, "URL.revokeObjectURL(self.location.href);"))
		.replace(/(new Worker\([^;]{0,200}?type:\s*)(["'`])module\2/g, (_, p, q) => (workers++, `${p}${q}classic${q}`));
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
await build({
	entryPoints: { guard: path.join(here, "src", "guard.js"), viewer: path.join(here, "src", "viewer.js") },
	outdir: out,
	bundle: true,
	format: "esm",
	splitting: true,
	minify: true,
	target: "es2022",
	legalComments: "none",
	chunkNames: "c-[hash]",
	logLevel: "warning",
	plugins: [
		{
			name: "classic-workers",
			setup(b) {
				b.onLoad({ filter: /@silurus[\\/]ooxml[\\/].*\.m?js$/ }, (a) => ({ contents: classic(fs.readFileSync(a.path, "utf8")), loader: "js" }));
			},
		},
	],
});

// Files the bundle loads at run time next to itself (new URL("x", import.meta.url)): the parsers' WebAssembly and
// the worker sources, copied from the package (scripts patched like the bundle).
const wanted = new Set();
const pending = fs.readdirSync(out).filter((f) => f.endsWith(".js"));
while (pending.length > 0) {
	const file = pending.pop();
	const text = fs.readFileSync(path.join(out, file), "utf8");
	for (const m of text.matchAll(/new URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g)) {
		const rel = path.posix.normalize(m[1].replace(/^\.\//, ""));
		if (rel === "." || rel.endsWith("/") || rel.startsWith("..") || wanted.has(rel)) continue;
		wanted.add(rel);
		const from = path.join(silurus, rel);
		if (!fs.existsSync(from)) throw new Error(`the viewer loads ${rel}, which @silurus/ooxml does not ship`);
		const to = path.join(out, rel);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		if (/\.m?js$/.test(rel)) {
			fs.writeFileSync(to, classic(fs.readFileSync(from, "utf8")));
			pending.push(rel);
		} else {
			fs.copyFileSync(from, to);
		}
	}
}
for (const kind of ["docx", "xlsx", "pptx"]) {
	const wasm = `${kind}_parser_bg.wasm`;
	if (!wanted.has(wasm)) fs.copyFileSync(path.join(silurus, wasm), path.join(out, wasm));
}
console.log(`patched preludes: ${preludes}, Worker constructors: ${workers}, files loaded at run time: ${wanted.size}`);
if (preludes < 3 || workers < 3) throw new Error("the worker patch no longer applies to @silurus/ooxml: review it before upgrading");

// The licence of what ships, and a manifest the server checks it serves exactly.
const licence = fs.readFileSync(path.join(silurus, "..", "LICENSE"), "utf8");
fs.writeFileSync(path.join(out, "THIRD_PARTY_NOTICES.txt"), `@silurus/ooxml 0.90.2 (MIT)\n\n${licence}`);
const files = [];
(function walk(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p);
		else if (e.name !== "SHA256SUMS") files.push(path.relative(out, p).split(path.sep).join("/"));
	}
})(out);
fs.writeFileSync(path.join(out, "SHA256SUMS"), files.map((f) => `${createHash("sha256").update(fs.readFileSync(path.join(out, f))).digest("hex")}  ${f}\n`).join(""));
