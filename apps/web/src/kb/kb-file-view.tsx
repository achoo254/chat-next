// The file of a stored-file document, above its note: its card and download,
// and where the browser can show it, a view of it opened only when asked.
//
// - A PDF is shown by the browser's own viewer only when the server checked
//   it safe (kb.proto KbFile.pdf_check): a PDF can run its own script in
//   that viewer whatever the page allows. Any other PDF, or one that cannot
//   be checked, shows the text read from it and the download, never the
//   file. On a computer it opens inside the page; on a phone, where an
//   embedded PDF shows its first page only, through a link to the whole file.
// - Word, Excel and PowerPoint open in the Office editor (kb-office.tsx,
//   loaded and framed only on the user's click) when the server names one.
import { lazy, Suspense, useEffect, useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, type KbDocument, type KbFile, type KbFileTextView } from "./kb-api.ts";
import { useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { kindLabel } from "./kb-model.ts";
import { officeOrigin } from "./kb-office-bridge.ts";
import { fileTextLabel } from "./kb-uploads.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

const KbOffice = lazy(() => import("./kb-office.tsx"));

const NARROW_QUERY = "(max-width: 760px)";

function narrow(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

export function isPdf(file: KbFile): boolean {
	return /\.pdf$/i.test(file.name);
}

type PdfView =
	| { readonly kind: "closed" }
	| { readonly kind: "opening" }
	| { readonly kind: "open"; readonly url: string }
	| { readonly kind: "blocked" }
	| { readonly kind: "failed"; readonly message: string };

type TextLoad = { readonly kind: "loading" } | { readonly kind: "ready"; readonly view: KbFileTextView } | { readonly kind: "failed" };

/** The text read from a file, shown in place of a file the browser does not show. */
function FileText({ file }: { file: KbFile }) {
	const copy = useKbCopy();
	const { api } = useKb();
	const [load, setLoad] = useState<TextLoad>({ kind: "loading" });
	useEffect(() => {
		let live = true;
		api.fileText(file.id).then(
			(view) => live && setLoad({ kind: "ready", view }),
			() => live && setLoad({ kind: "failed" }),
		);
		return () => {
			live = false;
		};
	}, [api, file.id]);
	return (
		<section className="kb-file-text" aria-label={copy.reader.fileText}>
			<h2>{copy.reader.fileText}</h2>
			{load.kind === "ready" && load.view.text !== "" ? (
				<div className="kb-file-text-body">{load.view.text}</div>
			) : (
				<p className="muted">{load.kind === "ready" ? copy.files.noText : load.kind === "failed" ? copy.common.failed : copy.files.loadingText}</p>
			)}
		</section>
	);
}

export function FileBox({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	const { api, selfId, status } = useKb();
	const { toasts } = useServices();
	const file = doc.file;
	const [pdf, setPdf] = useState<PdfView>(() => (file !== null && isPdf(file) && (file.pdfCheck === "active" || file.pdfCheck === "unknown") ? { kind: "blocked" } : { kind: "closed" }));
	const [office, setOffice] = useState(false);
	if (file === null) return null;

	const download = () =>
		api.fileUrl(file.id).then(
			(url) => {
				const link = document.createElement("a");
				link.href = url;
				link.rel = "noopener noreferrer";
				link.download = file.name;
				document.body.append(link);
				link.click();
				link.remove();
			},
			(err: unknown) => toasts.show(errorText(kbErrorKind(err), copy)),
		);

	const openPdf = () => {
		setPdf({ kind: "opening" });
		api.fileUrl(file.id, true).then(
			(url) => setPdf({ kind: "open", url }),
			(err: unknown) => setPdf(kbErrorKind(err) === "pdf_blocked" ? { kind: "blocked" } : { kind: "failed", message: errorText(kbErrorKind(err), copy) }),
		);
	};

	const editor = officeOrigin(status.officeOrigin);
	const opensInEditor = editor !== null && /\.(?:docx|xlsx|pptx)$/i.test(file.name);
	const editable = opensInEditor && status.writable && doc.ownerId === selfId && !narrowOrTouch();

	return (
		<>
			<div className="kb-file">
				<Icon name="file" />
				<div>
					<strong>{file.name}</strong>
					<span className="muted">
						{kindLabel(doc, copy)} · {fileTextLabel(file, copy)}
					</span>
				</div>
				{isPdf(file) && (pdf.kind === "closed" || pdf.kind === "opening" || pdf.kind === "failed") && (
					<button type="button" className="btn btn-sm" onClick={openPdf} disabled={pdf.kind === "opening"}>
						{copy.files.viewPdf}
					</button>
				)}
				{isPdf(file) && pdf.kind === "open" && (
					<button type="button" className="btn btn-sm" onClick={() => setPdf({ kind: "closed" })}>
						{copy.office.close}
					</button>
				)}
				{opensInEditor && !office && (
					<button type="button" className="btn btn-sm" onClick={() => setOffice(true)}>
						{editable ? copy.files.edit : copy.files.view}
					</button>
				)}
				<button type="button" className="btn btn-sm" onClick={() => void download()}>
					<Icon name="arrow-down" small />
					{copy.reader.download}
				</button>
			</div>
			{pdf.kind === "failed" && (
				<p className="note" role="alert">
					{pdf.message}
				</p>
			)}
			{pdf.kind === "open" &&
				(narrow() ? (
					<p className="note">
						<a href={pdf.url} target="_blank" rel="noopener noreferrer">
							{copy.files.openWholePdf}
						</a>
					</p>
				) : (
					<div className="kb-pdf">
						<iframe className="kb-pdf-frame" src={pdf.url} title={copy.files.pdfFrame(file.name)} referrerPolicy="no-referrer" />
						<a href={pdf.url} target="_blank" rel="noopener noreferrer" className="kb-pdf-whole">
							{copy.files.openWholePdf}
						</a>
					</div>
				))}
			{pdf.kind === "blocked" && (
				<>
					<p className="note" data-id="kb-pdf-blocked">
						{file.pdfCheck === "unknown" ? copy.files.pdfUnknown : copy.files.pdfActive}
					</p>
					<FileText file={file} />
				</>
			)}
			{office && editor !== null && (
				<Suspense fallback={<p className="note">{copy.office.loading}</p>}>
					<KbOffice document={doc} file={file} origin={editor} editable={editable} onClose={() => setOffice(false)} />
				</Suspense>
			)}
		</>
	);
}

/** Phones and touch screens only view Office files, as in the previous knowledge base. */
function narrowOrTouch(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)").matches;
}
