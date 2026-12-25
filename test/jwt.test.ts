import { beforeEach, describe, expect, it } from 'vitest';
import { base64url, utf8 } from '../src/encoding.js';
import { createVerifier, type Verifier } from '../src/jwt.js';
import { API_URL, CLIENT_ID, createMock, ISSUER, type Mock, PREVIEW_URL, SIGN_IN_URL } from './mock.js';

let mock: Mock;
let verifier: Verifier;
const seconds = () => Math.floor(mock.now() / 1000);
const claims = (overrides: Record<string, unknown> = {}) => ({
	iss: ISSUER,
	sub: 'user-1',
	aud: 'authenticated',
	exp: seconds() + 600,
	iat: seconds(),
	...overrides
});

beforeEach(async () => {
	mock = await createMock();
	verifier = createVerifier({ issuer: ISSUER, fetch: mock.fetch, now: mock.now });
});

const refused = (token: string | Promise<string>, reason: RegExp) =>
	expect(Promise.resolve(token).then((t) => verifier.verify(t))).rejects.toMatchObject({ code: 'invalid_token', message: reason });

describe('token verification', () => {
	it('accepts an access token of this issuer', async () => {
		expect(await verifier.verify(await mock.jwt(claims({ attrs: { plan: 'pro' } })))).toMatchObject({ sub: 'user-1', attrs: { plan: 'pro' } });
	});

	it('checks issuer and audience exactly', async () => {
		for (const iss of [`${ISSUER}/`, API_URL, SIGN_IN_URL, `${PREVIEW_URL}/auth/v1`, 'https://evil.apps.example.test/auth/v1']) {
			await refused(mock.jwt(claims({ iss })), /issuer/);
		}
		await refused(mock.jwt(claims({ aud: 'anon' })), /audience/);
		await refused(mock.jwt(claims({ aud: ['authenticated', 'x'] })), /audience/);
		await verifier.verify(await mock.jwt(claims({ aud: ['authenticated', 'x'], azp: 'authenticated' })));
		await refused(mock.jwt(claims({ aud: undefined })), /audience/);
	});

	it('an ID token is for the client id, and an access token is not', async () => {
		await refused(mock.jwt(claims({ aud: CLIENT_ID })), /audience/);
		const identity = createVerifier({ issuer: ISSUER, audience: CLIENT_ID, fetch: mock.fetch, now: mock.now });
		expect((await identity.verify(await mock.jwt(claims({ aud: CLIENT_ID })))).sub).toBe('user-1');
		await expect(identity.verify(await mock.jwt(claims()))).rejects.toMatchObject({ code: 'invalid_token', message: /audience/ });
	});

	it('checks expiry with 30 seconds of clock difference', async () => {
		await verifier.verify(await mock.jwt(claims({ exp: seconds() - 29 })));
		await refused(mock.jwt(claims({ exp: seconds() - 30 })), /expired/);
		await refused(mock.jwt(claims({ exp: undefined })), /expired/);
		await refused(mock.jwt(claims({ exp: '9999999999' })), /expired/);
		await refused(mock.jwt(claims({ nbf: seconds() + 31 })), /not valid yet/);
		await refused(mock.jwt(claims({ iat: seconds() + 31 })), /future/);
	});

	it('accepts ES256 only: no "none", no HMAC with the public key, no other curve', async () => {
		const good = await mock.jwt(claims());
		const [, body] = good.split('.');
		const header = (alg: string) => base64url(utf8(JSON.stringify({ alg, typ: 'JWT', kid: 'key-1' })));
		await refused(`${header('none')}.${body}.`, /malformed/);
		await refused(`${header('none')}.${body}.AAAA`, /ES256/);
		const hmacKey = await crypto.subtle.importKey('raw', utf8('public-key-bytes'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const mac = await crypto.subtle.sign('HMAC', hmacKey, utf8(`${header('HS256')}.${body}`));
		await refused(`${header('HS256')}.${body}.${base64url(new Uint8Array(mac))}`, /ES256/);
		await refused(mock.jwt(claims(), { alg: 'ES384' }), /ES256/);
	});

	it('refuses a changed payload, a foreign signature and malformed input', async () => {
		const good = await mock.jwt(claims());
		const [head, , signature] = good.split('.');
		const forged = base64url(utf8(JSON.stringify(claims({ sub: 'admin' }))));
		await refused(`${head}.${forged}.${signature}`, /signature mismatch/);
		const other = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
		await refused(mock.jwt(claims(), { key: other.privateKey }), /signature mismatch/);
		for (const bad of ['', 'a.b', 'a.b.c.d', 'not a token', `${head}.e30.!!!`, 'x'.repeat(20_000)]) {
			await expect(verifier.verify(bad)).rejects.toMatchObject({ code: 'invalid_token' });
		}
		await expect(verifier.verify(undefined as unknown as string)).rejects.toMatchObject({ code: 'invalid_token' });
	});

	it('caches the keys, and refetches for an unknown key at most once a minute', async () => {
		for (let i = 0; i < 5; i++) await verifier.verify(await mock.jwt(claims()));
		expect(mock.state.jwksFetches).toBe(1);

		// A flood of tokens naming unknown keys does not turn into a flood of fetches.
		for (let i = 0; i < 5; i++) await refused(mock.jwt(claims(), { kid: `unknown-${i}` }), /unknown key/);
		expect(mock.state.jwksFetches).toBe(1);

		// After a rotation the new key is picked up once the minute has passed.
		mock.rotateSigningKey();
		const rotated = await mock.jwt(claims());
		await refused(rotated, /unknown key/);
		mock.advance(61);
		await verifier.verify(await mock.jwt(claims()));
		expect(mock.state.jwksFetches).toBe(2);

		mock.advance(601);
		await verifier.verify(await mock.jwt(claims()));
		expect(mock.state.jwksFetches).toBe(3);
	});

	it('concurrent verifications share one key fetch; an unreachable host is a network error', async () => {
		const tokens = await Promise.all([1, 2, 3, 4].map(() => mock.jwt(claims())));
		await Promise.all(tokens.map((token) => verifier.verify(token)));
		expect(mock.state.jwksFetches).toBe(1);
		const offline = createVerifier({ issuer: ISSUER, fetch: () => Promise.reject(new TypeError('fetch failed')) });
		await expect(offline.verify(tokens[0]!)).rejects.toMatchObject({ code: 'network' });
	});
});
