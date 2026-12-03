// The "@" list of a group's message box: the members whose name matches what follows "@",
// above the box like the inline results of bots, the focus kept in the box. ↑ ↓ move, Enter or
// Tab picks, Esc closes the list until the text changes; a click picks without taking the
// focus from the box. The user is not in it. "@all", every member of the group, comes first
// while what is typed can still start it. Loaded with the first "@" typed in a group.
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { Member } from "../data/remote.ts";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useMembers } from "./members.ts";
import { MENTION_ALL_TEXT } from "./mention-entities.ts";
import { ChatAvatar } from "./parts.tsx";
import "../bots/inline-results.css";

/** Most members shown at once. */
const SHOWN = 8;

interface MentionListProps {
	readonly chatId: number;
	/** What follows "@" (no spaces). */
	readonly query: string;
	readonly listId: string;
	/** The box's keys go here first while the list is open: true when the list took the key. */
	readonly keysRef: RefObject<((event: KeyboardEvent) => boolean) | null>;
	/** The highlighted option's id, for the box's aria-activedescendant; null without one. */
	readonly onActive: (id: string | null) => void;
	readonly onPick: (member: Member) => void;
	/** "@all" was picked: every member of the group. */
	readonly onPickAll: () => void;
}

/** An option of the list: everyone, or one member. */
type MentionOption = { readonly kind: "all" } | { readonly kind: "member"; readonly member: Member };

export default function MentionList({ chatId, query, listId, keysRef, onActive, onPick, onPickAll }: MentionListProps) {
	const copy = useScreensCopy();
	const { members, status } = useMembers(chatId, query);
	const typed = query.toLowerCase();
	const everyone = MENTION_ALL_TEXT.slice(1).startsWith(typed) || copy.composer.mentionAll.toLowerCase().startsWith(typed);
	const shown: MentionOption[] = [
		...(everyone ? [{ kind: "all" } as const] : []),
		...members
			.filter((m) => !m.person.isSelf)
			.slice(0, SHOWN)
			.map((member) => ({ kind: "member", member }) as const),
	];
	const pick = (option: MentionOption) => (option.kind === "all" ? onPickAll() : onPick(option.member));
	// The highlight, for the query it was moved in: a new query starts at the top.
	const [moved, setMoved] = useState({ query, index: 0 });
	const index = moved.query === query ? Math.min(moved.index, Math.max(0, shown.length - 1)) : 0;
	const setActive = (i: number) => setMoved({ query, index: i });
	const optionId = (i: number) => `${listId}-${i}`;
	const activeId = shown.length > 0 ? optionId(index) : null;

	useLayoutEffect(() => onActive(activeId), [onActive, activeId]);
	useLayoutEffect(() => () => onActive(null), [onActive]);
	useEffect(() => {
		if (activeId !== null) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	useEffect(() => {
		keysRef.current = (event: KeyboardEvent): boolean => {
			const picked = shown[index];
			if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length > 0) {
				const step = event.key === "ArrowDown" ? 1 : -1;
				setActive((index + step + shown.length) % shown.length);
			} else if (((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) && picked !== undefined) {
				pick(picked);
			} else if (event.key === "Escape") {
				// Taken: the box closes the list until the text changes; not the Esc that cancels a reply.
				event.stopPropagation();
			} else {
				return false;
			}
			event.preventDefault();
			return true;
		};
		return () => {
			keysRef.current = null;
		};
	});

	if (status === "ready" && shown.length === 0) {
		return (
			<div className="inline-results" data-id="composer-mentions">
				<p className="inline-hint">{copy.composer.mentionNone}</p>
			</div>
		);
	}
	if (shown.length === 0) return null;
	return (
		<div className="inline-results" data-id="composer-mentions">
			<ul className="inline-list" id={listId} role="listbox" aria-label={copy.composer.mentionList}>
				{shown.map((option, i) => (
					<li
						key={option.kind === "all" ? "all" : option.member.person.id}
						id={optionId(i)}
						role="option"
						aria-selected={i === index}
						className={i === index ? "active" : undefined}
						data-id={option.kind === "all" ? "composer-mentions-all" : `composer-mentions-${option.member.person.id}`}
						onPointerMove={() => i !== index && setActive(i)}
						// The box keeps the focus: the pick happens before the click would take it.
						onPointerDown={(event) => {
							event.preventDefault();
							pick(option);
						}}
					>
						{option.kind === "all" ? (
							<>
								<span className="avatar sm av-violet" aria-hidden="true">
									@
								</span>
								<span className="inline-text">
									<b>{copy.composer.mentionAll}</b>
									<span>{MENTION_ALL_TEXT}</span>
								</span>
							</>
						) : (
							<>
								<ChatAvatar
									id={option.member.person.id}
									name={option.member.person.name}
									photoOf={option.member.person.id}
									photoId={option.member.person.photoId}
									size="sm"
								/>
								<span className="inline-text">
									<b>{option.member.person.name}</b>
									{option.member.person.username !== "" && !option.member.person.username.startsWith("ext_") && (
										<span>@{option.member.person.username}</span>
									)}
								</span>
							</>
						)}
					</li>
				))}
			</ul>
		</div>
	);
}
