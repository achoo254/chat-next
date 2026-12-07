// The share dialog of a document (design: Share.dc.html of the kb-into-chat
// plan): a secret link (made, replaced, revoked; its token shown once) and
// publication (after a preview and a confirm; search engines only when the
// owner turns it on). A topic of the AI memory may hold sensitive facts, so
// sharing one asks again first. «Only me» takes the document back and stops
// every link. A Confidential document is read by its owner only: making a
// link and publishing are locked, with the reason. Large dialog: the
// controls left, what readers see right.
import { useEffect, useState } from "react";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { kbErrorKind, newOpId, type KbDocument, type KbShare, type KbShareExpiry } from "./kb-api.ts";
import { KEYS, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { useKbCopy } from "./use-kb-copy.ts";

type Pending = "publish" | "link" | null;

const DAY = 86_400;

/** Days a link has left, rounded up; 0 for a link that never expires. */
export function daysLeft(expiresAt: number, now: number = Date.now() / 1000): number {
	return expiresAt === 0 ? 0 : Math.max(1, Math.ceil((expiresAt - now) / DAY));
}

export function ShareDialog({ document: doc, onClose }: { document: KbDocument; onClose: () => void }) {
	const copy = useKbCopy();
	const { api, data, status } = useKb();
	const { toasts } = useServices();
	const id = useDomId("kb-share");
	const [share, setShare] = useState<KbShare | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [expiry, setExpiry] = useState<KbShareExpiry>("7d");
	const [token, setToken] = useState("");
	const [pending, setPending] = useState<Pending>(null);
	const writable = status.writable;
	const fail = (err: unknown) => setError(errorText(kbErrorKind(err), copy));
	useEffect(() => {
		let active = true;
		api.share(doc.id).then(
			(s) => active && setShare(s),
			(err: unknown) => active && setError(errorText(kbErrorKind(err), copy)),
		);
		return () => {
			active = false;
		};
	}, [api, doc.id, copy]);

	const run = (call: () => Promise<KbShare>, done: string) => {
		if (busy) return;
		setBusy(true);
		setError("");
		call().then(
			(s) => {
				setShare(s);
				data.reload(KEYS.document(doc.id), KEYS.documents);
				toasts.show(done);
			},
			fail,
		).finally(() => setBusy(false));
	};
	const makeLink = () => {
		if (busy) return;
		setBusy(true);
		setError("");
		api.createShareLink(doc.id, expiry).then(
			(r) => {
				setShare(r.share);
				setToken(r.token);
				toasts.show(copy.share.linkCreated);
			},
			fail,
		).finally(() => setBusy(false));
	};
	const publish = () => run(() => api.setPublication(doc.id, true, false, newOpId()), copy.share.published);
	const revoke = () => {
		setToken("");
		run(() => api.revokeShareLink(doc.id, newOpId()), copy.share.revoked);
	};
	const onlyMe = () => {
		setToken("");
		run(() => api.setPublication(doc.id, false, false, newOpId()), copy.share.privateNow);
	};
	const askLink = () => (share?.inMemory === true ? setPending("link") : makeLink());
	const confirm = () => {
		const what = pending;
		setPending(null);
		if (what === "publish") publish();
		else if (what === "link") makeLink();
	};
	// While the share site is off (no origin) the path alone is shown.
	const linkUrl = token === "" ? "" : `${status.shareOrigin}/l/${token}`;
	const copyLink = () => void navigator.clipboard.writeText(linkUrl).then(
		() => toasts.show(copy.share.copied),
		() => undefined,
	);
	const off = !writable || busy || share === null;
	// Taking a share back stays open; giving one out does not.
	const confidential = doc.classification === "confidential";
	const giveOff = off || confidential;

	return (
		<Modal labelledBy={id} onClose={onClose} className={pending === null ? "large" : "narrow"}>
			<DialogHead id={id} title={pending === null ? copy.share.title(doc.title) : pending === "publish" ? copy.share.confirmPublicTitle : copy.share.memoryTitle} onClose={onClose} />
			{pending !== null ? (
				<>
					<div className="dlg-body stack">
						{pending === "publish" && <p>{copy.share.confirmPublic}</p>}
						{share?.inMemory === true && (
							<p className="note warn" role="alert">
								{copy.share.memoryWarn}
							</p>
						)}
					</div>
					<div className="dlg-foot">
						<button type="button" className="btn" onClick={() => setPending(null)}>
							{copy.common.cancel}
						</button>
						<button type="button" className="btn btn-primary" onClick={confirm}>
							{share?.inMemory === true ? copy.share.memoryConfirm : copy.share.publish}
						</button>
					</div>
				</>
			) : (
				<>
					<div className="dlg-body">
						{!writable && <p className="note">{copy.share.closed}</p>}
						{writable && status.shareOrigin === "" && <p className="note">{copy.share.siteOff}</p>}
						{confidential && (
							<p className="note" data-id="kb-share-confidential">
								{copy.share.confidential}
							</p>
						)}
						{error !== "" && (
							<p className="note warn" role="alert">
								{error}
							</p>
						)}
						<div className="dlg-cols">
							<div className="dlg-col">
								<section className="kb-share-sec" aria-label={copy.share.linkTitle}>
									<label className="kb-switch-row">
										<span className="grow">
											<strong>{copy.share.linkTitle}</strong>
											<span className="muted">{copy.share.linkNote}</span>
										</span>
										<input type="checkbox" role="switch" checked={share?.link != null} disabled={share?.link != null ? off : giveOff} onChange={() => (share?.link != null ? revoke() : askLink())} />
									</label>
									<div className="kb-share-link-row">
										<label className="field grow">
											<span>{copy.share.expiry}</span>
											<select className="input" value={expiry} disabled={giveOff} onChange={(event) => setExpiry(event.target.value as KbShareExpiry)}>
												{(["7d", "30d", "none"] as const).map((e) => (
													<option key={e} value={e}>
														{copy.share.expiries[e]}
													</option>
												))}
											</select>
										</label>
										{share?.link != null && (
											<>
												<button type="button" className="btn" disabled={giveOff} onClick={askLink}>
													{copy.share.newLink}
												</button>
												<button type="button" className="btn danger-text" disabled={off} onClick={revoke}>
													{copy.share.revoke}
												</button>
											</>
										)}
									</div>
									{linkUrl !== "" && (
										<div className="kb-share-made">
											<span>{copy.share.linkMade}</span>
											<input className="input" readOnly value={linkUrl} aria-label={copy.share.linkMade} onFocus={(event) => event.target.select()} />
											<button type="button" className="btn" onClick={copyLink}>
												{copy.share.copyLink}
											</button>
										</div>
									)}
									<span className="muted kb-share-hint">
										{share?.link != null ? `${copy.share.linkLive(daysLeft(share.link.expiresAt))} ` : `${copy.share.linkNone} `}
										{copy.share.linkOnce}
									</span>
								</section>
								<section className="kb-share-sec" aria-label={copy.share.publicTitle}>
									<label className="kb-switch-row">
										<span className="grow">
											<strong>{copy.share.publicTitle}</strong>
											<span className="muted">{copy.share.publicNote}</span>
										</span>
										<input type="checkbox" role="switch" checked={share?.isPublic === true} disabled={share?.isPublic === true ? off : giveOff} onChange={() => (share?.isPublic === true ? onlyMe() : setPending("publish"))} />
									</label>
									<label className="kb-switch-row">
										<span className="grow">
											<strong>{copy.share.indexTitle}</strong>
											<span className="muted">{copy.share.indexNote}</span>
										</span>
										<input
											type="checkbox"
											role="switch"
											checked={share?.indexable === true}
											disabled={giveOff || share?.isPublic !== true}
											onChange={() => run(() => api.setPublication(doc.id, true, share?.indexable !== true, newOpId()), copy.share.published)}
										/>
									</label>
								</section>
							</div>
							<aside className="dlg-col kb-share-aside" aria-label={copy.share.whatTitle}>
								<h3>{copy.share.whatTitle}</h3>
								{copy.share.what.map((line) => (
									<p key={line}>{line}</p>
								))}
								<h3>{copy.share.onlyMeTitle}</h3>
								<p>{copy.share.onlyMeNote}</p>
							</aside>
						</div>
					</div>
					<div className="dlg-foot">
						<button type="button" className="btn" disabled={off || (share?.isPublic !== true && share?.link == null)} onClick={onlyMe}>
							{copy.share.onlyMe}
						</button>
						<span className="kb-share-spacer" />
						{share?.isPublic === true && status.shareOrigin !== "" && (
							<a className="btn" href={`${status.shareOrigin}/d/${doc.id}`} target="_blank" rel="noopener noreferrer">
								{copy.share.viewAsOutsider}
							</a>
						)}
						<button type="button" className="btn btn-primary" onClick={onClose}>
							{copy.share.done}
						</button>
					</div>
				</>
			)}
		</Modal>
	);
}
