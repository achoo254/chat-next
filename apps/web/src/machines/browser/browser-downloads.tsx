// The files the machine's browser downloaded (tunelo 3.97.0+), under its
// live view: a download still running on the machine shows its progress, a
// finished one "Lưu", which reads it from the machine in pieces and hands it
// to this device's own download.
import { useState } from "react";
import { BrowserDownloadState, type BrowserDownload } from "@achoo254/chat-proto/remote/remote";
import { formatBytes } from "../../messaging/media/media-format.ts";
import { useI18n } from "../../i18n/i18n.tsx";
import type { MachineLink } from "../link/machine-link.ts";
import { errorText } from "../use-machines.ts";
import { useMachinesCopy } from "../use-machines-copy.ts";
import { BrowserIcon } from "./browser-icons.tsx";
import { readDownload, saveFile } from "./browser-transfer.ts";

/** The newest shown; the machine keeps a few more for an hour. */
const SHOWN = 3;

interface BrowserDownloadsProps {
	link: MachineLink;
	downloads: readonly BrowserDownload[];
	ai: string;
}

export function BrowserDownloads({ link, downloads, ai }: BrowserDownloadsProps) {
	const b = useMachinesCopy().browser;
	if (downloads.length === 0) return null;
	return (
		<section className="mx-browser-downloads" aria-label={b.downloads} data-id="browser-downloads">
			<ul>
				{downloads.slice(0, SHOWN).map((d) => (
					<DownloadRow key={d.downloadId} link={link} download={d} ai={ai} />
				))}
			</ul>
		</section>
	);
}

type Saving = { kind: "idle" } | { kind: "reading"; percent: number } | { kind: "saved" } | { kind: "error"; text: string };

function DownloadRow({ link, download, ai }: { link: MachineLink; download: BrowserDownload; ai: string }) {
	const t = useMachinesCopy();
	const b = t.browser;
	const { locale } = useI18n();
	const [saving, setSaving] = useState<Saving>({ kind: "idle" });
	const total = Number(download.totalBytes);
	const received = Number(download.receivedBytes);

	const save = () => {
		setSaving({ kind: "reading", percent: 0 });
		readDownload(link, download.downloadId, (share) => setSaving({ kind: "reading", percent: Math.round(share * 100) })).then(
			(blob) => {
				saveFile(blob, download.name);
				setSaving({ kind: "saved" });
			},
			(err: unknown) => setSaving({ kind: "error", text: errorText(t, err, ai) }),
		);
	};

	let status: string;
	if (download.state === BrowserDownloadState.FAILED) status = b.downloadFailed;
	else if (download.state !== BrowserDownloadState.DONE) status = b.downloading(total > 0 ? Math.round((received / total) * 100) : null);
	else if (saving.kind === "reading") status = b.saving(saving.percent);
	else if (saving.kind === "error") status = saving.text;
	else status = formatBytes(total > 0 ? total : received, locale);

	return (
		<li className="mx-browser-download" data-id="browser-download">
			<span className="mx-browser-download-name" title={download.name}>
				{download.name}
			</span>
			<span className={saving.kind === "error" ? "mx-error mx-browser-download-status" : "muted mx-browser-download-status"} role="status">
				{status}
			</span>
			{download.state === BrowserDownloadState.DONE && (
				<button
					type="button"
					className="btn btn-sm"
					title={b.saveHint(download.name)}
					aria-label={b.saveHint(download.name)}
					disabled={saving.kind === "reading"}
					onClick={save}
					data-id="browser-download-save"
				>
					<BrowserIcon name="download" small />
					{saving.kind === "saved" ? b.saved : b.save}
				</button>
			)}
		</li>
	);
}
