import { base64url, fromBase64, text, utf8 } from './encoding.js';

/**
 * Authenticated encryption of small JSON values for cookies: AES-256-GCM with a key derived
 * from the project's secret key by HKDF-SHA-256. `purpose` separates the session cookie from
 * the sign-in transaction cookie, so one can never be replayed as the other.
 */
export interface Sealer {
	seal(value: unknown): Promise<string>;
	/** `undefined` for anything not sealed by this key and purpose, or tampered with. */
	open<T>(sealed: string | undefined): Promise<T | undefined>;
}

const VERSION = 'v1';

export function createSealer(secretKey: string, purpose: string): Sealer {
	let key: Promise<CryptoKey> | undefined;
	const derive = () =>
		(key ??= crypto.subtle
			.importKey('raw', utf8(secretKey), 'HKDF', false, ['deriveKey'])
			.then((material) =>
				crypto.subtle.deriveKey(
					{ name: 'HKDF', hash: 'SHA-256', salt: utf8('oxarium-sdk'), info: utf8(`${VERSION}:${purpose}`) },
					material,
					{ name: 'AES-GCM', length: 256 },
					false,
					['encrypt', 'decrypt']
				)
			));
	const aad = utf8(purpose);

	return {
		async seal(value) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const sealed = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv, additionalData: aad },
				await derive(),
				utf8(JSON.stringify(value))
			);
			return `${VERSION}.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
		},
		async open<T>(sealed: string | undefined) {
			if (!sealed) return undefined;
			const [version, iv, data, ...rest] = sealed.split('.');
			if (version !== VERSION || !iv || !data || rest.length) return undefined;
			try {
				const plain = await crypto.subtle.decrypt(
					{ name: 'AES-GCM', iv: fromBase64(iv), additionalData: aad },
					await derive(),
					fromBase64(data)
				);
				return JSON.parse(text(new Uint8Array(plain))) as T;
			} catch {
				return undefined;
			}
		}
	};
}
