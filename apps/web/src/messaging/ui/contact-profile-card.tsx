// The card of a contact profile (Danh bạ › Telegram, Zalo), on the right of
// the list like a contact's card: what the user entered, what the AI
// noted (Telegram only, editable through «Sửa»), and the linked chats (the
// private chat and the groups shared with the person). «Cập nhật bằng AI» asks
// the private chat's AI panel for a new AI part, which the user saves there. «Xoá» asks first;
// it removes the profile, never a message or a contact.
import { useState } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import { Link, navigate, paths } from "../../router.tsx";
import { useContactProfiles } from "../data/contact-profiles.ts";
import type { ContactProfile } from "../data/reply-assistant-api.ts";
import { useServices } from "../data/services.tsx";
import { fullDate } from "../data/format.ts";
import { useI18n } from "../../i18n/i18n.tsx";
import { CommonChatsSection } from "./common-chats.tsx";
import { privateChatWith } from "./mention-menu.tsx";
import { ChatAvatar, DialogHead, Modal, useDomId } from "./parts.tsx";
import { openAiPanel, useUi } from "./ui-context.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

export function ContactProfileCard({ profile }: { profile: ContactProfile }) {
	const t = useReplyCopy();
	const services = useServices();
	const ui = useUi();
	const { locale } = useI18n();
	const [store] = useContactProfiles();
	const [confirming, setConfirming] = useState(false);
	const id = useDomId("profile");
	const chatId = privateChatWith(services.store, profile.userId);
	const telegram = profile.app === "telegram";
	const role = profile.role === "" ? "" : t.roles[profile.role];

	const remove = () => {
		store.remove(profile.userId).then(
			() => {
				services.toasts.show(t.card.removed(profile.displayName));
				navigate(paths.contacts());
			},
			() => services.toasts.show(t.failed),
		);
	};
	const refresh = () => {
		openAiPanel(ui, chatId, { ask: t.card.aiAsk(profile.displayName) });
		navigate(paths.chat(chatId));
	};
	const fields: readonly (readonly [string, string])[] = [
		[t.card.addressForm, profile.addressForm],
		[t.card.department, profile.department],
		[t.card.projects, profile.projects.join(", ")],
		[t.card.notes, profile.notes],
	];

	return (
		<div className="contact-card cp-card" role="group" aria-labelledby={id}>
			<Link to={paths.contacts()} className="icon-btn narrow-only contact-back" aria-label={t.card.back}>
				<Icon name="back" />
			</Link>
			<div className="info-hero">
				<ChatAvatar id={profile.userId} name={profile.displayName} size="lg" />
				<h2 id={id}>{profile.displayName}</h2>
				<span className="muted">{[role, t.apps[profile.app]].filter((part) => part !== "").join(" · ")}</span>
			</div>
			<div className="profile-actions">
				{chatId !== 0 && (
					<Link to={paths.chat(chatId)} className="btn btn-primary">
						<Icon name="message" />
						{t.card.privateChat}
					</Link>
				)}
				<button type="button" className="btn" onClick={() => ui.dialog.set({ kind: "contactProfile", userId: profile.userId })}>
					<Icon name="edit" />
					{t.card.edit}
				</button>
				<button type="button" className="btn danger-text" onClick={() => setConfirming(true)}>
					<Icon name="trash" />
					{t.card.remove}
				</button>
			</div>
			<div className="info-sec">
				<dl className="cp-fields">
					{fields
						.filter(([, value]) => value !== "")
						.map(([label, value]) => (
							<div key={label}>
								<dt>{label}</dt>
								<dd>{value}</dd>
							</div>
						))}
				</dl>
			</div>
			{telegram && (
				<div className="info-sec" data-id="profile-ai">
					<h3>{t.card.aiPart}</h3>
					<p className="note">{chatId === 0 ? t.card.aiNoChat : t.card.aiHint}</p>
					<dl className="cp-fields">
						<div>
							<dt>{t.card.aiSummary}</dt>
							<dd>{profile.aiSummary === "" ? "—" : profile.aiSummary}</dd>
						</div>
						<div>
							<dt>{t.card.aiTopics}</dt>
							<dd>{profile.aiTopics.length === 0 ? "—" : profile.aiTopics.join(", ")}</dd>
						</div>
					</dl>
					{profile.aiUpdatedAt !== 0 && <p className="note">{t.card.aiUpdated(fullDate(profile.aiUpdatedAt, locale))}</p>}
					{chatId !== 0 && (
						<button type="button" className="btn btn-sm" onClick={refresh}>
							<Icon name="refresh" small />
							{t.card.aiRefresh}
						</button>
					)}
				</div>
			)}
			<CommonChatsSection userId={profile.userId} />
			{confirming && (
				<Modal labelledBy={`${id}-remove`} onClose={() => setConfirming(false)} className="narrow">
					<DialogHead id={`${id}-remove`} title={t.card.removeTitle} onClose={() => setConfirming(false)} />
					<div className="dlg-body stack">
						<p>{t.card.removeBody(profile.displayName)}</p>
					</div>
					<div className="dlg-foot">
						<button type="button" className="btn" onClick={() => setConfirming(false)}>
							{t.cancel}
						</button>
						<button type="button" className="btn btn-danger" onClick={remove}>
							{t.card.remove}
						</button>
					</div>
				</Modal>
			)}
		</div>
	);
}
