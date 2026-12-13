export function readCookies(header: string | null): Map<string, string> {
	const cookies = new Map<string, string>();
	for (const pair of (header ?? '').split(';')) {
		const index = pair.indexOf('=');
		if (index < 1) continue;
		const name = pair.slice(0, index).trim();
		// The first value wins: a cookie planted for a parent path cannot shadow ours.
		if (!cookies.has(name)) cookies.set(name, pair.slice(index + 1).trim());
	}
	return cookies;
}

/** `__Host-` cookies: host-only, `Secure`, `Path=/`. Never readable from script. */
export function cookie(name: string, value: string, maxAge: number): string {
	return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

/** Browsers keep at least 4096 bytes per cookie, attributes included. */
const CHUNK = 3800;
const MAX_CHUNKS = 4;

/** A value too long for one cookie is spread over `name`, `name.1`, `name.2`, … */
export function chunked(name: string, value: string, maxAge: number, previous: Map<string, string>): string[] {
	const parts: string[] = [];
	for (let at = 0; at < value.length; at += CHUNK) parts.push(value.slice(at, at + CHUNK));
	if (parts.length > MAX_CHUNKS) throw new RangeError('session too large for cookies');
	const out = parts.map((part, index) => cookie(index ? `${name}.${index}` : name, part, maxAge));
	// Chunks of an earlier, longer value must not survive.
	for (let index = Math.max(parts.length, 1); index < MAX_CHUNKS; index++) {
		if (previous.has(`${name}.${index}`)) out.push(cookie(`${name}.${index}`, '', 0));
	}
	return out;
}

export function readChunked(name: string, cookies: Map<string, string>): string | undefined {
	let value = cookies.get(name);
	if (!value) return undefined;
	for (let index = 1; index < MAX_CHUNKS; index++) {
		const part = cookies.get(`${name}.${index}`);
		if (!part) break;
		value += part;
	}
	return value;
}

export function clearChunked(name: string, cookies: Map<string, string>): string[] {
	const out = [cookie(name, '', 0)];
	for (let index = 1; index < MAX_CHUNKS; index++) {
		if (cookies.has(`${name}.${index}`)) out.push(cookie(`${name}.${index}`, '', 0));
	}
	return out;
}

/**
 * The `Cookie` header a request would carry after the browser stored these `Set-Cookie` values:
 * what the rest of the same request should see once a session was refreshed in front of it.
 */
export function applySetCookies(header: string | null, setCookies: string[]): string {
	const cookies = readCookies(header);
	for (const line of setCookies) {
		const pair = line.split(';', 1)[0]!;
		const index = pair.indexOf('=');
		if (index < 1) continue;
		const name = pair.slice(0, index).trim();
		const value = pair.slice(index + 1).trim();
		if (value === '' || /;\s*max-age=0\b/i.test(line)) cookies.delete(name);
		else cookies.set(name, value);
	}
	return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}
