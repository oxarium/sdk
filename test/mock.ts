// A small in-process stand-in for the sign-in host of one workspace: OIDC endpoints, the
// server API and webhook keys, behind a `fetch` function. It follows contract/auth.md and
// billing.md closely enough to refuse what the real one refuses.
import { base64, base64url, fromBase64, sha256, utf8 } from '../src/encoding.js';

export const ISSUER = 'https://acme.auth.example.test';
export const CLIENT_ID = 'billing-api-k3x9';
export const SECRET_KEY = 'oxs_test_0123456789abcdef0123456789abcdef';
export const APP = 'https://app.example.test';

interface Code {
	challenge: string;
	redirectUri: string;
	nonce: string;
	userId: string;
	scope: string;
}

export interface MockUser {
	id: string;
	email: string;
	email_verified: boolean;
	name: string | null;
	picture: string | null;
	status: 'active' | 'banned';
	attributes: Record<string, unknown>;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
	json({ type: 'about:blank', title: code, status, code, request_id: 'req_1', ...extra }, status);

export async function createMock() {
	let time = Date.parse('2026-12-12T10:00:00Z');
	const signing = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const publicJwk = await crypto.subtle.exportKey('jwk', signing.publicKey);
	let kid = 'key-1';
	const webhookKey = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const webhookPublic = base64(new Uint8Array(await crypto.subtle.exportKey('raw', webhookKey.publicKey)));
	// A preview's events are signed with a key of their own, published at `…/preview`.
	const previewKey = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const previewPublic = base64(new Uint8Array(await crypto.subtle.exportKey('raw', previewKey.publicKey)));

	const users = new Map<string, MockUser>();
	const codes = new Map<string, Code>();
	const refreshTokens = new Map<string, { userId: string; family: string; used: boolean }>();
	const revokedFamilies = new Set<string>();
	const balances = new Map<string, number>();
	const ledgerKeys = new Map<string, { body: string; entry: Record<string, unknown> }>();
	const entitlements = new Map<string, { entitlement: string; expires_at: string | null; source: string }[]>();
	const payments = new Map<string, Record<string, unknown>>();
	const events: Record<string, unknown>[] = [];
	const calls: { method: string; path: string; headers: Headers; body: string }[] = [];
	/** `issuer`: the sign-in host's name now. It goes on answering at the one it had. */
	const state = { issuer: ISSUER, jwksFetches: 0, webhookKeyFetches: 0, previewKeyFetches: 0, tokenCalls: 0, down: false, accessLifetime: 600 };
	let counter = 0;
	const id = (prefix: string) => `${prefix}_${++counter}`;

	async function jwt(claims: Record<string, unknown>, options: { alg?: string; key?: CryptoKey; kid?: string } = {}) {
		const head = base64url(utf8(JSON.stringify({ alg: options.alg ?? 'ES256', typ: 'JWT', kid: options.kid ?? kid })));
		const body = base64url(utf8(JSON.stringify(claims)));
		const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, options.key ?? signing.privateKey, utf8(`${head}.${body}`));
		return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
	}

	const seconds = () => Math.floor(time / 1000);

	function accessToken(user: MockUser, overrides: Record<string, unknown> = {}) {
		return jwt({
			iss: state.issuer,
			sub: user.id,
			aud: CLIENT_ID,
			sid: `sid_${user.id}`,
			scope: 'openid email profile offline_access attributes',
			env: 'production',
			attrs: user.attributes,
			iat: seconds(),
			exp: seconds() + state.accessLifetime,
			...overrides
		});
	}

	async function tokens(user: MockUser, nonce: string | undefined, family: string) {
		const refresh = id('rt');
		refreshTokens.set(refresh, { userId: user.id, family, used: false });
		return {
			token_type: 'Bearer',
			expires_in: state.accessLifetime,
			access_token: await accessToken(user),
			refresh_token: refresh,
			...(nonce === undefined
				? {}
				: {
						id_token: await jwt({
							iss: state.issuer,
							sub: user.id,
							aud: CLIENT_ID,
							nonce,
							email: user.email,
							email_verified: user.email_verified,
							name: user.name,
							picture: user.picture,
							iat: seconds(),
							exp: seconds() + 600
						})
					})
		};
	}

	function clientOk(request: { headers: Headers }): boolean {
		const expected = `Basic ${base64(utf8(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(SECRET_KEY)}`))}`;
		return request.headers.get('authorization') === expected;
	}
	const keyOk = (headers: Headers) => headers.get('authorization') === `Bearer ${SECRET_KEY}`;

	async function handle(method: string, url: URL, headers: Headers, body: string): Promise<Response> {
		const path = url.pathname;
		if (path === '/.well-known/jwks.json') {
			state.jwksFetches++;
			return json({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'ES256' }] });
		}
		if (path === `/.well-known/oxarium-webhook-keys/${CLIENT_ID}`) {
			state.webhookKeyFetches++;
			return json({ keys: [{ key_id: 'wk-1', public_key: webhookPublic, created_at: '2026-12-01T00:00:00Z', retires_at: null }] });
		}
		if (path === `/.well-known/oxarium-webhook-keys/${CLIENT_ID}/preview`) {
			state.previewKeyFetches++;
			return json({ keys: [{ key_id: 'wkp-1', public_key: previewPublic, created_at: '2026-12-01T00:00:00Z', retires_at: null }] });
		}
		if (path === '/token' && method === 'POST') {
			state.tokenCalls++;
			if (!clientOk({ headers })) return json({ error: 'invalid_client' }, 401);
			const form = new URLSearchParams(body);
			if (form.get('grant_type') === 'authorization_code') {
				const code = codes.get(form.get('code') ?? '');
				codes.delete(form.get('code') ?? '');
				if (!code || code.redirectUri !== form.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
				const challenge = base64url(await sha256(form.get('code_verifier') ?? ''));
				if (challenge !== code.challenge) return json({ error: 'invalid_grant' }, 400);
				return json(await tokens(users.get(code.userId)!, code.nonce, id('family')));
			}
			if (form.get('grant_type') === 'refresh_token') {
				const record = refreshTokens.get(form.get('refresh_token') ?? '');
				if (!record || revokedFamilies.has(record.family)) return json({ error: 'invalid_grant' }, 400);
				if (record.used) {
					// Reuse of a rotated token: the whole family is revoked.
					revokedFamilies.add(record.family);
					return json({ error: 'invalid_grant' }, 400);
				}
				const user = users.get(record.userId);
				if (!user || user.status === 'banned') return json({ error: 'invalid_grant' }, 400);
				record.used = true;
				return json(await tokens(user, undefined, record.family));
			}
			return json({ error: 'unsupported_grant_type' }, 400);
		}
		if (path === '/revoke' && method === 'POST') {
			const record = refreshTokens.get(new URLSearchParams(body).get('token') ?? '');
			if (record) revokedFamilies.add(record.family);
			return new Response(null, { status: 200 });
		}
		if (path === '/v1/me' && method === 'GET') {
			const token = (headers.get('authorization') ?? '').replace('Bearer ', '');
			const claims = JSON.parse(new TextDecoder().decode(fromBase64(token.split('.')[1] ?? ''))) as { sub: string };
			const user = users.get(claims.sub);
			if (!user || user.status === 'banned') return problem(401, 'unauthenticated');
			return json(user);
		}
		if (!path.startsWith('/v1/')) return problem(404, 'not_found');
		if (!keyOk(headers)) return problem(401, 'unauthenticated');

		const parts = path.split('/').slice(2).map(decodeURIComponent);
		if (parts[0] === 'users' && parts.length === 2 && method === 'GET') {
			const user = users.get(parts[1]!);
			return user ? json(user) : problem(404, 'not_found');
		}
		if (parts[0] === 'users' && parts.length === 1 && method === 'GET') {
			const email = url.searchParams.get('email');
			return json({ data: [...users.values()].filter((u) => !email || u.email === email), next_cursor: null });
		}
		if (parts[0] === 'users' && parts[2] === 'attributes' && method === 'PATCH') {
			const user = users.get(parts[1]!);
			if (!user) return problem(404, 'not_found');
			const patch = JSON.parse(body) as Record<string, unknown>;
			if ('plan' in patch && !['free', 'pro', null].includes(patch.plan as string | null)) {
				return problem(422, 'validation_failed', { errors: [{ field: 'plan', code: 'invalid_option' }] });
			}
			for (const [name, value] of Object.entries(patch)) {
				if (value === null) delete user.attributes[name];
				else user.attributes[name] = value;
			}
			return json(user);
		}
		if (parts[0] === 'users' && parts[2] === 'entitlements') return json(entitlements.get(parts[1]!) ?? []);
		if (parts[0] === 'users' && parts[2] === 'subscriptions') return json([]);
		if (parts[0] === 'users' && parts[2] === 'balances') {
			const rows = [...balances].filter(([key]) => key.startsWith(`${parts[1]}:`)).map(([key, balance]) => ({ ledger: key.split(':')[1], balance }));
			return json({ data: rows });
		}
		if (parts[0] === 'sessions' && parts[1] === 'verify') {
			const session = (JSON.parse(body) as { session_id: string }).session_id;
			const user = [...users.values()].find((u) => `sid_${u.id}` === session && u.status === 'active');
			return json(user ? { active: true, user_id: user.id } : { active: false });
		}
		if (parts[0] === 'checkouts' && method === 'POST') {
			const request = JSON.parse(body) as Record<string, unknown>;
			if (request.product === 'unknown') return problem(404, 'not_found');
			if (request.product === 'pro_monthly' && !request.user_id) return problem(422, 'user_required');
			const payment = {
				id: id('pay'),
				reference: `BILL-${String(counter).padStart(6, '0')}`,
				status: 'pending',
				mode: 'test',
				amount: 150000,
				currency: 'IDR',
				user_id: request.user_id ?? null,
				expires_at: new Date(time + 86_400_000).toISOString(),
				metadata: request.metadata
			};
			payments.set(payment.id, { ...payment, request });
			return json({ checkout_url: `${ISSUER}/pay/${payment.id}`, expires_at: payment.expires_at, payment }, 201);
		}
		if (parts[0] === 'payments' && parts.length === 2) {
			const payment = payments.get(parts[1]!);
			return payment ? json(payment) : problem(404, 'not_found');
		}
		if (parts[0] === 'payments') {
			const user = url.searchParams.get('user_id');
			return json({ data: [...payments.values()].filter((p) => !user || p.user_id === user), next_cursor: null });
		}
		if (parts[0] === 'ledgers' && (parts[2] === 'credit' || parts[2] === 'debit') && method === 'POST') {
			const key = headers.get('idempotency-key');
			if (!key || key.length < 8) return problem(422, 'validation_failed', { errors: [{ field: 'Idempotency-Key', code: 'required' }] });
			const known = ledgerKeys.get(key);
			const fingerprint = `${path}|${body}`;
			if (known) {
				return known.body === fingerprint ? json({ ...known.entry, replayed: true }) : problem(409, 'idempotency_key_reused');
			}
			const request = JSON.parse(body) as { user_id: string; amount: number; reason: string; reference?: string };
			const account = `${request.user_id}:${parts[1]}`;
			const before = balances.get(account) ?? 0;
			const after = parts[2] === 'credit' ? before + request.amount : before - request.amount;
			if (after < 0) return problem(409, 'insufficient_balance', { balance: before });
			balances.set(account, after);
			const entry = {
				id: id('entry'),
				ledger: parts[1],
				user_id: request.user_id,
				direction: parts[2],
				amount: request.amount,
				balance_after: after,
				reason: request.reason,
				reference: request.reference ?? null,
				payment_id: null,
				project_id: 'project-mock',
				actor: 'project backend',
				replayed: false,
				created_at: new Date(time).toISOString()
			};
			ledgerKeys.set(key, { body: fingerprint, entry });
			return json(entry, 201);
		}
		if (parts[0] === 'ledgers' && parts[2] === 'entries') {
			return json({ data: [...ledgerKeys.values()].map((k) => k.entry).filter((e) => e.ledger === parts[1]), next_cursor: null });
		}
		if (parts[0] === 'events' && method === 'POST') {
			events.push(JSON.parse(body) as Record<string, unknown>);
			return new Response(null, { status: 202 });
		}
		return problem(404, 'not_found');
	}

	const fetcher: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.origin !== ISSUER && url.origin !== state.issuer) throw new TypeError(`unexpected host ${url.origin}`);
		if (state.down) throw new TypeError('fetch failed');
		const body = await request.text();
		calls.push({ method: request.method, path: url.pathname + url.search, headers: request.headers, body });
		return handle(request.method, url, request.headers, body);
	};

	return {
		fetch: fetcher,
		state,
		calls,
		users,
		events,
		payments,
		entitlements,
		balances,
		now: () => time,
		advance(secondsForward: number) {
			time += secondsForward * 1000;
		},
		addUser(user: Partial<MockUser> = {}): MockUser {
			const created: MockUser = {
				id: `0193a000-0000-7000-8000-00000000000${users.size + 1}`,
				email: 'rani@example.com',
				email_verified: true,
				name: 'Rani Wijaya',
				picture: null,
				status: 'active',
				attributes: { plan: 'free' },
				...user
			};
			users.set(created.id, created);
			return created;
		},
		/** The sign-in host's side of `/authorize`: the user signs in, the browser is sent back. */
		authorize(location: string, user: MockUser, overrides: { state?: string; error?: string } = {}): string {
			const url = new URL(location);
			if (url.origin + url.pathname !== `${ISSUER}/authorize`) throw new Error(`not the authorize endpoint: ${location}`);
			const q = url.searchParams;
			if (q.get('response_type') !== 'code' || q.get('client_id') !== CLIENT_ID) throw new Error('bad authorize request');
			if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) throw new Error('PKCE S256 required');
			if (!q.get('state') || !q.get('nonce')) throw new Error('state and nonce required');
			const back = new URL(q.get('redirect_uri')!);
			back.searchParams.set('state', overrides.state ?? q.get('state')!);
			if (overrides.error) {
				back.searchParams.set('error', overrides.error);
				return back.href;
			}
			const code = id('code');
			codes.set(code, {
				challenge: q.get('code_challenge')!,
				redirectUri: q.get('redirect_uri')!,
				nonce: q.get('nonce')!,
				userId: user.id,
				scope: q.get('scope') ?? ''
			});
			back.searchParams.set('code', code);
			return back.href;
		},
		jwt,
		accessToken,
		rotateSigningKey() {
			kid = `rotated-${++counter}`;
		},
		/** A delivery as the platform sends it. */
		async webhook(
			type: string,
			data: Record<string, unknown>,
			options: {
				at?: number;
				keyId?: string | null;
				id?: string;
				/** The event's `environment`; default production. */
				environment?: 'production' | 'preview';
				/** Whose key signs it; default the event's environment. */
				signer?: 'production' | 'preview';
			} = {}
		) {
			const environment = options.environment ?? 'production';
			const signer = options.signer ?? environment;
			const event = {
				id: options.id ?? id('evt'),
				type,
				created_at: new Date(time).toISOString(),
				workspace_id: 'ws_1',
				project_id: 'prj_1',
				environment,
				data
			};
			const body = JSON.stringify(event);
			const timestamp = String(options.at ?? seconds());
			const key = signer === 'preview' ? previewKey : webhookKey;
			const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key.privateKey, utf8(`${timestamp}.${body}`));
			const headers: Record<string, string> = {
				'content-type': 'application/json',
				'x-event-id': event.id,
				'x-timestamp': timestamp,
				'x-signature': base64(new Uint8Array(signature))
			};
			if (options.keyId !== null) headers['x-signature-key'] = options.keyId ?? (signer === 'preview' ? 'wkp-1' : 'wk-1');
			return { event, body, headers };
		}
	};
}

export type Mock = Awaited<ReturnType<typeof createMock>>;

/** A browser's cookie jar, reduced to what the tests need. */
export class Jar {
	private readonly cookies = new Map<string, string>();
	take(response: Response): void {
		for (const line of response.headers.getSetCookie()) {
			const [pair = '', ...attributes] = line.split('; ');
			const name = pair.slice(0, pair.indexOf('='));
			const value = pair.slice(pair.indexOf('=') + 1);
			if (!value || attributes.includes('Max-Age=0')) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
	}
	get header(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
	}
	get(name: string): string | undefined {
		return this.cookies.get(name);
	}
	set(name: string, value: string): void {
		this.cookies.set(name, value);
	}
	names(): string[] {
		return [...this.cookies.keys()];
	}
}
