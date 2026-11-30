// The contact line of a profile, the 1-1 info column and the contacts card
// (mockups/chat.html#user-profile, #info-panels, #contacts): whether the
// person is in your contacts and since when, with one button to add or
// remove them. Adding someone changes only your list, never theirs. The
// server never takes a person of a synced chat into that list: a Telegram or
// Zalo person has a contact profile instead (contact-profile-entry.tsx), so
// everyone gets exactly one line.
import { Code, ConnectError } from "@connectrpc/connect";
import { Suspense, lazy, useEffect, useState } from "react";
import { Icon } from "../../components/icon.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { contactsOf, useContacts } from "../data/contacts.ts";
import { shortDate } from "../data/format.ts";
import { useServices } from "../data/services.tsx";
import { Glyph } from "./glyphs.tsx";

/** The line of a Telegram or Zalo person, loaded only for one. */
const ProfileRow = lazy(() => import("./contact-profile-entry.tsx").then((m) => ({ default: m.ProfileRow })));

/** The app `userId` is from, "" for a Chat user; null until the server says. `known` is what the caller knows already. */
function useSourceApp(userId: number, known: string | undefined): string | null {
	const { remote } = useServices();
	const [loaded, setLoaded] = useState<{ userId: number; app: string } | null>(null);
	useEffect(() => {
		if (known !== undefined) return;
		let active = true;
		remote.people([userId]).then(
			([person]) => {
				if (active && person !== undefined) setLoaded({ userId, app: person.externalSource ?? "" });
			},
			() => undefined,
		);
		return () => {
			active = false;
		};
	}, [remote, userId, known]);
	if (known !== undefined) return known;
	return loaded?.userId === userId ? loaded.app : null;
}

/** The one contact line of a person; `app`: the app they are from when known ("" for a Chat user), else the server is asked. */
export function ContactLine({ userId, name, app }: { userId: number; name: string; app?: string | undefined }) {
	const source = useSourceApp(userId, app);
	if (source === null) return null;
	if (source === "") return <ContactRow userId={userId} name={name} />;
	return (
		<Suspense fallback={null}>
			<ProfileRow userId={userId} name={name} app={source} />
		</Suspense>
	);
}

function ContactRow({ userId, name }: { userId: number; name: string }) {
	const copy = useScreensCopy();
	const { locale } = useI18n();
	const { remote, toasts } = useServices();
	const contacts = useContacts(remote);
	const [busy, setBusy] = useState(false);
	if (contacts.status !== "ready") return null;
	const inList = contacts.ids.has(userId);
	const addedAt = contacts.entries.find((entry) => entry.person.id === userId)?.addedAt ?? 0;
	const t = copy.contacts;
	const toggle = () => {
		setBusy(true);
		const store = contactsOf(remote);
		(inList ? store.remove(userId) : store.add({ userId }).then(() => undefined))
			.then(
				() => toasts.show(inList ? t.removed(name) : t.added(name)),
				(err: unknown) => toasts.show(ConnectError.from(err).code === Code.FailedPrecondition ? t.full : copy.common.failed),
			)
			.finally(() => setBusy(false));
	};
	return (
		<div className="row contact-state" data-state={inList ? "in" : "out"}>
			{inList ? <Glyph name="user-check" /> : <Icon name="user" />}
			<span className="grow">
				<span className="contact-title">{inList ? t.inList : t.notInList}</span>
				<small>{inList ? (addedAt > 0 ? t.addedOn(shortDate(addedAt, locale)) : t.inListSub) : t.notInListSub}</small>
			</span>
			<button type="button" className={inList ? "btn btn-compact" : "btn btn-compact btn-primary"} aria-busy={busy} disabled={busy} onClick={toggle}>
				{inList ? <Glyph name="user-minus" /> : <Icon name="user-plus" />}
				<span>{inList ? t.removeFrom : t.addTo}</span>
			</button>
		</div>
	);
}
