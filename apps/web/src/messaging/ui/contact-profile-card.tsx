// The card of a contact profile (Danh bạ › Telegram, Zalo), on the right of
// the list like a contact's card: what the user entered, what the analyses
// noted (Telegram only, editable through «Sửa»), the open items with «Xong»
// and «Bỏ», and the linked chats (the private chat and the groups shared with
// the person). «Xoá» asks first; it removes the profile and its open items,
// never a message or a contact.
import { EventKeys } from "@achoo254/chat-core";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { Link, navigate, paths } from "../../router.tsx";
import { eventsOf, useContactProfiles } from "../data/contact-profiles.ts";
import { shortDate } from "../data/format.ts";
import type { ContactProfile, OpenItem, OpenItemStatus } from "../data/reply-assistant-api.ts";
import { useServices } from "../data/services.tsx";
import { CommonChatsSection } from "./common-chats.tsx";
import { privateChatWith } from "./mention-menu.tsx";
import { ChatAvatar, DialogHead, Modal, useDomId } from "./parts.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { useUi } from "./ui-context.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

/**
 * The open items of a Telegram profile (null until read), read again when the server says the profile changed, after
 * the account was synced anew and after one is closed here; `close` takes one off at once. Only the answer to the
 * newest read shows: an older one could bring back an item closed meanwhile.
 */
function useOpenItems(profile: ContactProfile): { readonly items: readonly OpenItem[] | null; readonly close: (id: number) => void } {
	const services = useServices();
	const [store] = useContactProfiles();
	const { userId } = profile;
	const [shown, setShown] = useState<{ readonly userId: number; readonly items: readonly OpenItem[] } | null>(null);
	const reads = useRef(0);
	const events = eventsOf(services);
	const telegram = profile.app === "telegram";
	const load = useEffectEvent(() => {
		const read = ++reads.current;
		store.api.openItems(userId).then(
			(list) => {
				if (read === reads.current) setShown({ userId, items: list.filter((item) => item.status === "open") });
			},
			() => undefined,
		);
	});
	useEffect(() => {
		if (!telegram) return;
		load();
		const offs = [EventKeys.contactProfiles, EventKeys.accountReset].map((key) => events?.subscribe(key, () => load()));
		return () => {
			for (const off of offs) off?.();
		};
	}, [store, events, userId, telegram]);
	const [closed, setClosed] = useState(0);
	useEffect(() => {
		if (closed > 0) load();
	}, [closed]);
	const close = (id: number) => {
		reads.current++;
		setShown((current) => (current === null ? null : { ...current, items: current.items.filter((item) => item.id !== id) }));
		setClosed((n) => n + 1);
	};
	return { items: shown?.userId === userId ? shown.items : null, close };
}

function ItemRow({ item, t, locale, onSet }: { item: OpenItem; t: ReplyCopy; locale: string; onSet: (item: OpenItem, status: OpenItemStatus) => void }) {
	const who = item.direction === "owner" ? t.card.ownerOwes : item.direction === "they" ? t.card.theyOwe : "";
	const due = item.dueAt > 0 ? t.card.due(shortDate(item.dueAt, locale)) : "";
	return (
		<li className="cp-item">
			<span className="grow">
				{item.text}
				{(who !== "" || due !== "") && <small>{[who, due].filter((part) => part !== "").join(" · ")}</small>}
			</span>
			<button type="button" className="btn btn-sm" onClick={() => onSet(item, "done")}>
				{t.card.done}
			</button>
			<button type="button" className="btn btn-sm" onClick={() => onSet(item, "dismissed")}>
				{t.card.dismiss}
			</button>
		</li>
	);
}

export function ContactProfileCard({ profile }: { profile: ContactProfile }) {
	const t = useReplyCopy();
	const { locale } = useI18n();
	const services = useServices();
	const ui = useUi();
	const [store] = useContactProfiles();
	const { items, close } = useOpenItems(profile);
	const [confirming, setConfirming] = useState(false);
	const id = useDomId("profile");
	const chatId = privateChatWith(services.store, profile.userId);
	const telegram = profile.app === "telegram";
	const role = profile.role === "" ? "" : t.roles[profile.role];

	const setStatus = (item: OpenItem, status: OpenItemStatus) => {
		store.api.setOpenItemStatus(item.id, status).then(
			() => close(item.id),
			() => services.toasts.show(t.card.itemFailed),
		);
	};
	const remove = () => {
		store.remove(profile.userId).then(
			() => {
				services.toasts.show(t.card.removed(profile.displayName));
				navigate(paths.contacts());
			},
			() => services.toasts.show(t.failed),
		);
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
					<p className="note">{t.card.aiHint}</p>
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
					<h3>{t.card.openItems}</h3>
					{items !== null && items.length === 0 && <p className="note">{t.card.noOpenItems}</p>}
					{items !== null && items.length > 0 && (
						<ul className="plain">
							{items.map((item) => (
								<ItemRow key={item.id} item={item} t={t} locale={locale} onSet={setStatus} />
							))}
						</ul>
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
