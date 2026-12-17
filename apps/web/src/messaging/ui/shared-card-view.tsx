// Cards of a place or a contact a message shares (Telegram's location, live
// location, venue and contact, imported by the bridge): drawn like the link
// preview card. Loaded with the first such message a chat shows.
import type { SharedContact, SharedLocation, StoredMessage } from "@achoo254/chat-core";
import { lazy, Suspense } from "react";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { CopyButton } from "./parts.tsx";
import "./shared-card.css";

const CardPhoto = lazy(() => import("../media/media-content.tsx").then((m) => ({ default: m.CardPhoto })));

/** OpenStreetMap at the point, zoomed to a street. */
export function mapUrl(location: SharedLocation): string {
	const lat = location.latitude.toFixed(6);
	const lon = location.longitude.toFixed(6);
	return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
}

/** The point as people read it: degrees with five decimals (about a metre). */
export function coordinates(location: SharedLocation): string {
	return `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`;
}

export function LocationCard({ location }: { location: SharedLocation }) {
	"use no memo";
	const copy = useScreensCopy().sharedCard;
	return (
		<div className="lp share-card" data-id="message-location">
			<span className="site">{copy.location}</span>
			{location.title !== "" && <b>{location.title}</b>}
			{location.address !== "" && <span className="desc">{location.address}</span>}
			<span className="share-coords">{coordinates(location)}</span>
			<a className="share-action" href={mapUrl(location)} target="_blank" rel="noopener noreferrer" data-id="message-location-map">
				{copy.openMap}
			</a>
		</div>
	);
}

/** A contact card; message is the one carrying it, whose context fetches the card's picture. */
export function ContactCard({ contact, message }: { contact: SharedContact; message: StoredMessage }) {
	"use no memo";
	const copy = useScreensCopy().sharedCard;
	// tel: takes the digits and a leading "+"; the shown number keeps its spaces.
	const dial = contact.phone.replace(/[^\d+]/g, "");
	const photo = contact.photo;
	return (
		<div className={photo === undefined ? "lp share-card" : "lp share-card has-thumb"} data-id="message-contact">
			<span className="site">{copy.contact}</span>
			{contact.name !== "" && <b>{contact.name}</b>}
			{contact.phone !== "" && (
				<span className="share-phone">
					<a className="share-action" href={`tel:${dial}`} aria-label={copy.call(contact.phone)} data-id="message-contact-call">
						{contact.phone}
					</a>
					<CopyButton text={contact.phone} label={copy.copyNumber} copiedLabel={copy.numberCopied} small />
				</span>
			)}
			{photo !== undefined && (
				<Suspense fallback={<span className="thumb" aria-hidden="true" />}>
					<CardPhoto message={message} photo={photo} label={copy.contactPhoto} />
				</Suspense>
			)}
		</div>
	);
}
