// What bun gives for a file imported `with { type: "file" }`: its path.
declare module "pdfjs-dist/build/pdf.min.mjs" {
	const path: string;
	export default path;
}
declare module "pdfjs-dist/build/pdf.worker.min.mjs" {
	const path: string;
	export default path;
}
