import { fromBase64, text, utf8 } from './encoding.js';
import { OxariumError } from './errors.js';

export interface JwtClaims {
	iss: string;
	sub: string;
	aud: string | string[];
	exp: number;
	iat?: number;
	nbf?: number;
	[claim: string]: unknown;
}

/** `aud` of every access token. What tells projects, and production from a preview, is the issuer. */
export const ACCESS_AUDIENCE = 'authenticated';

export interface VerifierOptions {
	/** Exact issuer: `<OXARIUM_API_URL>/auth/v1`, which production and each preview have for themselves. */
	issuer: string;
	/** Whom the token must be for. Default `authenticated`: an access token. An ID token is for the client id. */
	audience?: string;
	fetch?: typeof fetch;
	now?: () => number;
	/** Seconds of clock difference tolerated. Default 30. */
	clockSkew?: number;
}

export interface Verifier {
	/** Resolves with the claims of a valid token; rejects with `invalid_token` otherwise. */
	verify(token: string): Promise<JwtClaims>;
}

/** Checks a token that must be for `audience`. */
export type TokenCheck = (token: string, audience: string) => Promise<JwtClaims>;

interface Jwk {
	kid?: string;
	kty?: string;
	crv?: string;
	alg?: string;
	use?: string;
	x?: string;
	y?: string;
}

const JWKS_TTL = 10 * 60_000;
const REFETCH_INTERVAL = 60_000;
const MAX_TOKEN_LENGTH = 16_384;

const invalid = (reason: string, cause?: unknown) =>
	new OxariumError('invalid_token', `invalid token: ${reason}`, { cause });

function json(part: string, what: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text(fromBase64(part)));
		if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// falls through
	}
	throw invalid(`${what} is not a JSON object`);
}

/**
 * Verifies ES256 tokens of one issuer for one audience against the issuer's published keys.
 * Keys are cached for 10 minutes and fetched again when a token names an unknown key, at
 * most once a minute. Create one verifier per process and reuse it.
 */
export function createVerifier({ audience = ACCESS_AUDIENCE, ...options }: VerifierOptions): Verifier {
	const check = createTokenCheck(options);
	return { verify: (token) => check(token, audience) };
}

/** The same for both kinds of token: the audience comes with each, the keys are fetched once. */
export function createTokenCheck(options: Omit<VerifierOptions, 'audience'>): TokenCheck {
	const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
	const now = options.now ?? Date.now;
	const skew = options.clockSkew ?? 30;
	const keys = new Map<string, CryptoKey>();
	let fetchedAt = -Infinity;
	let pending: Promise<void> | undefined;

	async function load(): Promise<void> {
		let body: { keys?: Jwk[] };
		try {
			const response = await fetcher(`${options.issuer}/.well-known/jwks.json`, {
				headers: { accept: 'application/json' },
				redirect: 'error'
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			body = (await response.json()) as { keys?: Jwk[] };
		} catch (cause) {
			throw new OxariumError('network', 'could not fetch the signing keys', { cause });
		}
		const next = new Map<string, CryptoKey>();
		for (const jwk of body.keys ?? []) {
			if (!jwk.kid || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) continue;
			if (jwk.use && jwk.use !== 'sig') continue;
			try {
				next.set(
					jwk.kid,
					await crypto.subtle.importKey(
						'jwk',
						{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
						{ name: 'ECDSA', namedCurve: 'P-256' },
						false,
						['verify']
					)
				);
			} catch {
				// A key this runtime cannot read is skipped.
			}
		}
		keys.clear();
		for (const [kid, key] of next) keys.set(kid, key);
		fetchedAt = now();
	}

	function refresh(): Promise<void> {
		pending ??= load().finally(() => (pending = undefined));
		return pending;
	}

	async function keyFor(kid: string): Promise<CryptoKey> {
		if (now() - fetchedAt > JWKS_TTL) await refresh();
		let key = keys.get(kid);
		if (!key && now() - fetchedAt >= REFETCH_INTERVAL) {
			await refresh();
			key = keys.get(kid);
		}
		if (!key) throw invalid('signed with an unknown key');
		return key;
	}

	return async (token, audience) => {
		if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) throw invalid('malformed');
		const parts = token.split('.');
		if (parts.length !== 3 || parts.some((part) => !part)) throw invalid('malformed');
		const [head, body, signature] = parts as [string, string, string];
		const header = json(head, 'header');
		// One algorithm, named here and never taken from the token: no `none`, no HMAC with
		// the public key.
		if (header.alg !== 'ES256') throw invalid('algorithm is not ES256');
		if (typeof header.kid !== 'string' || !header.kid) throw invalid('no key id');
		if (header.crit !== undefined) throw invalid('unsupported critical header');

		const key = await keyFor(header.kid);
		let signed: boolean;
		try {
			signed = await crypto.subtle.verify(
				{ name: 'ECDSA', hash: 'SHA-256' },
				key,
				fromBase64(signature),
				utf8(`${head}.${body}`)
			);
		} catch (cause) {
			throw invalid('signature unreadable', cause);
		}
		if (!signed) throw invalid('signature mismatch');

		const claims = json(body, 'payload');
		const seconds = now() / 1000;
		if (claims.iss !== options.issuer) throw invalid('wrong issuer');
		const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
		if (!audiences.includes(audience)) throw invalid('wrong audience');
		// Several audiences without naming us as the authorized party: not for us.
		if (audiences.length > 1 && claims.azp !== audience) throw invalid('wrong audience');
		if (typeof claims.exp !== 'number' || claims.exp + skew <= seconds) throw invalid('expired');
		if (typeof claims.nbf === 'number' && claims.nbf - skew > seconds) throw invalid('not valid yet');
		if (typeof claims.iat === 'number' && claims.iat - skew > seconds) throw invalid('issued in the future');
		if (typeof claims.sub !== 'string' || !claims.sub) throw invalid('no subject');
		return claims as JwtClaims;
	};
}
