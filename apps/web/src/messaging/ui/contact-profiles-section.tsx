// Danh bạ › Telegram and Zalo: the user's contact profiles under the contact
// list, one section per app, searched with the list's own box (names without
// accents). A row shows the display name, the role and department and, for
// Telegram, the open items; it opens the profile card on the right.
// «Gợi ý danh bạ» lists the people the user writes with most to approve.
import { fold } from "@achoo254/chat-core";
import type { ReactNode } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import { Link, paths } from "../../router.tsx";
import { profilesOf, useContactProfiles } from "../data/contact-profiles.ts";
import type { ContactApp, ContactProfile } from "../data/reply-assistant-api.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { ContactProfileCard } from "./contact-profile-card.tsx";
import { ChatAvatar } from "./parts.tsx";
import { useUi } from "./ui-context.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

const APPS: readonly ContactApp[] = ["telegram", "zalo"];

/** "Sếp · Kỹ thuật · 2 việc còn mở": what a row says under the name. */
export function profileLine(t: ReplyCopy, profile: ContactProfile): string {
	const parts = [profile.role === "" ? "" : t.roles[profile.role], profile.department];
	if (profile.app === "telegram" && profile.openItemCount > 0) parts.push(t.sections.openItems(profile.openItemCount));
	return parts.filter((part) => part !== "").join(" · ");
}

/** Whether a profile matches the search (`needle` folded already; "" matches all). */
export function profileMatches(profile: ContactProfile, needle: string): boolean {
	return needle === "" || fold(profile.displayName).includes(needle) || fold(profile.department).includes(needle) || profile.projects.some((p) => fold(p).includes(needle));
}

/** The profile's card when `userId` has a contact profile, else `children` (the contact's card). */
export function ProfileCardOr({ userId, children }: { userId: number; children: ReactNode }) {
	const [, snapshot] = useContactProfiles();
	const profile = snapshot.byId.get(userId);
	// Until the profiles are in, nothing: a profile's person would flash the contact's card first.
	if (snapshot.status === "idle" || snapshot.status === "loading") return null;
	return profile === undefined ? children : <ContactProfileCard profile={profile} />;
}

export function ContactProfilesSection({ needle, userId }: { needle: string; userId: number }) {
	const t = useReplyCopy();
	const ui = useUi();
	const [, snapshot] = useContactProfiles();
	if (snapshot.status !== "ready") return null;
	return (
		<>
			{APPS.map((app, index) => {
				const all = profilesOf(snapshot, app);
				const shown = all.filter((profile) => profileMatches(profile, needle));
				// While searching, an app with no match says nothing.
				if (needle !== "" && shown.length === 0) return null;
				return (
					<section key={app} aria-label={t.apps[app]} data-id={`profiles-${app}`}>
						<div className="cp-section-head">
							<span className="grow">{t.apps[app]}</span>
							{index === 0 && (
								<button type="button" className="btn btn-sm" onClick={() => ui.dialog.set({ kind: "contactSuggestions" })}>
									<Icon name="user-plus" small />
									{t.sections.suggest}
								</button>
							)}
						</div>
						{index === 0 && <p className="cp-note">{t.sections.note}</p>}
						{all.length === 0 ? (
							<p className="cp-empty">{t.sections.empty}</p>
						) : (
							<ul className="chats contact-list" aria-label={t.apps[app]}>
								{shown.map((profile) => (
									<li key={profile.userId}>
										<Link to={paths.contacts(profile.userId)} className="chat-row contact-row" current={profile.userId === userId}>
											<ChatAvatar id={profile.userId} name={profile.displayName} />
											<span className="tx">
												<span className="name">
													<span className="title-text">{profile.displayName}</span>
												</span>
												<span className="preview">{profileLine(t, profile)}</span>
											</span>
										</Link>
									</li>
								))}
							</ul>
						)}
					</section>
				);
			})}
		</>
	);
}
