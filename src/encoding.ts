const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);
export const text = (bytes: Uint8Array): string => decoder.decode(bytes);

export function base64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function base64url(bytes: Uint8Array): string {
	return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes base64 and base64url. Throws on anything else. */
export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) throw new TypeError('not base64');
	const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export function randomToken(bytes = 32): string {
	return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * Compares two strings in time that depends on their lengths only, never on where they
 * differ. Used for `state`, `nonce` and other values an attacker may guess at.
 */
export function timingSafeEqual(a: string, b: string): boolean {
	const left = utf8(a);
	const right = utf8(b);
	let difference = left.length ^ right.length;
	for (let i = 0; i < left.length; i++) difference |= left[i]! ^ (right[i % (right.length || 1)] ?? 0);
	return difference === 0;
}

export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
	const bytes = typeof data === 'string' ? utf8(data) : data;
	return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}
