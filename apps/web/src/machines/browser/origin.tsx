/** The site split for showing: scheme and port quiet, host bold (a look-alike is easier to spot). */
export function originParts(origin: string): { scheme: string; host: string; port: string } {
	try {
		const url = new URL(origin);
		return { scheme: `${url.protocol}//`, host: url.hostname, port: url.port ? `:${url.port}` : "" };
	} catch {
		return { scheme: "", host: origin, port: "" };
	}
}

export function Origin({ origin }: { origin: string }) {
	const { scheme, host, port } = originParts(origin);
	return (
		<span className="mx-origin mono">
			<span className="muted">{scheme}</span>
			<strong>{host}</strong>
			<span className="muted">{port}</span>
		</span>
	);
}
