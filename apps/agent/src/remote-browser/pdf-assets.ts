// pdf.js for the PDF viewer (pdf-viewer.ts). bun builds both files into tunelo's one program;
// `with { type: "file" }` gives the path of that embedded copy (of the installed package when tunelo
// runs from source). Only imported once a PDF is opened, and never by the tests.
import { readFile } from "node:fs/promises";
import libPath from "pdfjs-dist/build/pdf.min.mjs" with { type: "file" };
import workerPath from "pdfjs-dist/build/pdf.worker.min.mjs" with { type: "file" };
import type { PdfAssets } from "./pdf-viewer.ts";

export async function loadPdfAssets(): Promise<PdfAssets> {
	const [lib, worker] = await Promise.all([readFile(libPath), readFile(workerPath)]);
	return { lib, worker };
}
