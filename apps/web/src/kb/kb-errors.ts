// The words for a refused or failed knowledge base call.
import type { KbErrorKind } from "./kb-api.ts";
import type { KbCopy } from "./copy-vi.ts";

/** A sentence for a failed action (a toast or a line in a dialog). */
export function errorText(kind: KbErrorKind, copy: KbCopy): string {
	switch (kind) {
		case "not_found":
			return copy.errors.notFound;
		case "forbidden":
			return copy.errors.forbidden;
		case "closed":
		case "disabled":
			return copy.errors.closed;
		case "invalid":
			return copy.errors.invalid;
		case "too_large":
			return copy.errors.tooLarge;
		case "storage_full":
			return copy.errors.storageFull;
		case "files_off":
			return copy.errors.filesOff;
		case "no_file":
			return copy.errors.noFile;
		case "network":
			return copy.errors.network;
		case "confidential":
			return copy.errors.confidential;
		default:
			return copy.common.failed;
	}
}

/** Why a file was not stored, finishing "Chưa lưu: …". */
export function refusalReason(kind: KbErrorKind, copy: KbCopy, maxMb: number): string {
	switch (kind) {
		case "unsupported_type":
			return copy.errors.unsupportedType;
		case "wrong_content":
			return copy.errors.wrongContent;
		case "encrypted":
			return copy.errors.encrypted;
		case "unsafe_archive":
			return copy.errors.unsafeArchive;
		case "too_large":
			return copy.uploads.tooLarge(maxMb);
		default:
			return errorText(kind, copy);
	}
}
