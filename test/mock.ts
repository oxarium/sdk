// A small in-process stand-in for the platform, behind a `fetch` function: the API host of one
// project (OAuth endpoints, server API, webhook keys; a preview's below its path), and the sign-in
// host's part, which happens in the browser. It follows contract/auth.md and billing.md closely
// enough to refuse what the real one refuses.
import { base64, base64url, fromBase64, sha256, utf8 } from '../src/encoding.js';

/** The workspace's sign-in host. Browsers go there; a call from the app's server is an error here. */
export const SIGN_IN_URL = 'https://acme.auth.example.test';
/** The project's API host. Its name says nothing about the client id. */
export const API_URL = 'https://shopdata.apps.example.test';
/** The address of the preview `pr-7`. */
export const PREVIEW_URL = `${API_URL}/preview/pr-7`;
export const ISSUER = `${API_URL}/auth/v1`;
export const CLIENT_ID = 'k3x9b7q2mz';
export const SECRET_KEY = 'oxs_test_0123456789abcdef0123456789abcdef';
export const PREVIEW_SECRET_KEY = 'oxs_test_fedcba9876543210fedcba9876543210';
export const APP = 'https://app.example.test';
export const PREVIEW_APP = 'https://app-pr-7.example.test';

/** What production's app is given, as options and as variables. */
export const OPTIONS = { apiUrl: API_URL, signInUrl: SIGN_IN_URL, clientId: CLIENT_ID, secretKey: SECRET_KEY };
export const VARIABLES = {
	OXARIUM_API_URL: API_URL,
	OXARIUM_SIGN_IN_URL: SIGN_IN_URL,
	OXARIUM_CLIENT_ID: CLIENT_ID,
	OXARIUM_SECRET_KEY: SECRET_KEY
};

type Kind = 'production' | 'preview';

interface Environment {
	kind: Kind;
	/** Where it is below the API host. */
	path: string;
	secretKey: string;
	signing: CryptoKeyPair;
	kid: string;
	webhookKey: CryptoKeyPair;
	webhookKeyId: string;
}

interface Code {
	challenge: string;
	redirectUri: string;
	nonce: string;
	userId: string;
	scope: string;
	kind: Kind;
}

interface RefreshToken {
	userId: string;
	family: string;
	/** Where it is known. A preview's from before version 0.2 is known nowhere. */
	kind: Kind | 'nowhere';
	/** Used at this time (seconds): its answer is given again for half a minute. */
	used?: { at: number; answer: Record<string, unknown> };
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
	const es256 = async () =>
		(await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const ed25519 = async () => (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	// Production and the previews have keys of their own, and neither lists the other's.
	const production: Environment = {
		kind: 'production',
		path: '',
		secretKey: SECRET_KEY,
		signing: await es256(),
		kid: 'key-1',
		webhookKey: await ed25519(),
		webhookKeyId: 'wk-1'
	};
	const preview: Environment = {
		kind: 'preview',
		path: '/preview/pr-7',
		secretKey: PREVIEW_SECRET_KEY,
		signing: await es256(),
		kid: 'pkey-1',
		webhookKey: await ed25519(),
		webhookKeyId: 'wkp-1'
	};
	const environments = { production, preview };
	/** The workspace's own key: it signed the tokens of version 0.1. */
	const workspaceKey = await es256();

	const users = new Map<string, MockUser>();
	const codes = new Map<string, Code>();
	const refreshTokens = new Map<string, RefreshToken>();
	const revokedFamilies = new Set<string>();
	const balances = new Map<string, number>();
	const ledgerKeys = new Map<string, { body: string; entry: Record<string, unknown> }>();
	const entitlements = new Map<string, { entitlement: string; expires_at: string | null; source: string }[]>();
	const payments = new Map<string, Record<string, unknown>>();
	const events: Record<string, unknown>[] = [];
	/** `path` is what follows the environment's address. */
	const calls: { method: string; url: string; path: string; headers: Headers; body: string }[] = [];
	/** `apiUrl`: the API host's name now. It goes on answering at the one it had. */
	const state = { apiUrl: API_URL, jwksFetches: 0, webhookKeyFetches: 0, previewKeyFetches: 0, tokenCalls: 0, down: false, accessLifetime: 600 };
	const issuerOf = (environment: Environment) => `${state.apiUrl}${environment.path}/auth/v1`;
	let counter = 0;
	const id = (prefix: string) => `${prefix}_${++counter}`;

	/** Signed with production's key unless another is given. */
	async function jwt(claims: Record<string, unknown>, options: { alg?: string; key?: CryptoKey; kid?: string } = {}) {
		const head = base64url(utf8(JSON.stringify({ alg: options.alg ?? 'ES256', typ: 'JWT', kid: options.kid ?? production.kid })));
		const body = base64url(utf8(JSON.stringify(claims)));
		const key = options.key ?? production.signing.privateKey;
		const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${head}.${body}`));
		return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
	}

	const seconds = () => Math.floor(time / 1000);

	const signedBy = (environment: Environment) => ({ key: environment.signing.privateKey, kid: environment.kid });

	function accessToken(user: MockUser, overrides: Record<string, unknown> = {}, kind: Kind = 'production') {
		const environment = environments[kind];
		return jwt(
			{
				iss: issuerOf(environment),
				sub: user.id,
				aud: 'authenticated',
				role: 'authenticated',
				client_id: CLIENT_ID,
				sid: `sid_${user.id}`,
				session_id: `sid_${user.id}`,
				scope: 'openid email profile offline_access attributes',
				env: kind,
				attrs: user.attributes,
				iat: seconds(),
				exp: seconds() + state.accessLifetime,
				...overrides
			},
			signedBy(environment)
		);
	}

	function idToken(user: MockUser, overrides: Record<string, unknown> = {}, kind: Kind = 'production') {
		const environment = environments[kind];
		return jwt(
			{
				iss: issuerOf(environment),
				sub: user.id,
				aud: CLIENT_ID,
				sid: `sid_${user.id}`,
				email: user.email,
				email_verified: user.email_verified,
				name: user.name,
				picture: user.picture,
				iat: seconds(),
				exp: seconds() + 600,
				...overrides
			},
			signedBy(environment)
		);
	}

	/** What the sign-in host gave to version 0.1: the workspace is the issuer, the app the audience. */
	const oldAccessToken = (user: MockUser, kind: Kind = 'production') =>
		jwt(
			{ iss: SIGN_IN_URL, sub: user.id, aud: CLIENT_ID, client_id: CLIENT_ID, sid: `sid_${user.id}`, env: kind, iat: seconds(), exp: seconds() + 600 },
			{ key: workspaceKey.privateKey, kid: 'ws-1' }
		);

	function refreshToken(userId: string, family: string, kind: RefreshToken['kind']): string {
		const token = id('rt');
		refreshTokens.set(token, { userId, family, kind });
		return token;
	}

	async function tokens(user: MockUser, nonce: string | undefined, family: string, kind: Kind) {
		return {
			token_type: 'Bearer',
			expires_in: state.accessLifetime,
			access_token: await accessToken(user, {}, kind),
			refresh_token: refreshToken(user.id, family, kind),
			id_token: await idToken(user, nonce === undefined ? {} : { nonce }, kind)
		};
	}

	/** A browser that sends a secret key gets the answer of a wrong one. */
	const fromBrowser = (headers: Headers) => headers.has('origin') || headers.has('sec-fetch-site');
	function clientOk(headers: Headers, environment: Environment): boolean {
		const expected = `Basic ${base64(utf8(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(environment.secretKey)}`))}`;
		return headers.get('authorization') === expected && !fromBrowser(headers);
	}
	const keyOk = (headers: Headers, environment: Environment) =>
		headers.get('authorization') === `Bearer ${environment.secretKey}` && !fromBrowser(headers);

	async function handle(environment: Environment, path: string, method: string, url: URL, headers: Headers, body: string): Promise<Response> {
		const { kind } = environment;
		if (path === '/auth/v1/.well-known/openid-configuration') {
			const issuer = issuerOf(environment);
			return json({
				issuer,
				authorization_endpoint: `${SIGN_IN_URL}/oauth/authorize${kind === 'preview' ? '?preview=pr-7' : ''}`,
				token_endpoint: `${issuer}/oauth/token`,
				revocation_endpoint: `${issuer}/oauth/revoke`,
				jwks_uri: `${issuer}/.well-known/jwks.json`,
				end_session_endpoint: `${SIGN_IN_URL}/logout`,
				authorization_response_iss_parameter_supported: true
			});
		}
		if (path === '/auth/v1/.well-known/jwks.json') {
			state.jwksFetches++;
			const jwk = await crypto.subtle.exportKey('jwk', environment.signing.publicKey);
			return json({ keys: [{ ...jwk, kid: environment.kid, use: 'sig', alg: 'ES256' }] });
		}
		if (path === '/.well-known/oxarium-webhook-keys') {
			if (kind === 'preview') state.previewKeyFetches++;
			else state.webhookKeyFetches++;
			const raw = new Uint8Array(await crypto.subtle.exportKey('raw', environment.webhookKey.publicKey));
			return json({ keys: [{ key_id: environment.webhookKeyId, public_key: base64(raw), created_at: '2026-12-01T00:00:00Z' }] });
		}
		if (path === '/auth/v1/oauth/token' && method === 'POST') {
			state.tokenCalls++;
			if (!clientOk(headers, environment)) return json({ error: 'invalid_client' }, 401);
			const form = new URLSearchParams(body);
			if (form.get('grant_type') === 'authorization_code') {
				const code = codes.get(form.get('code') ?? '');
				// Another environment's is unknown here, and stays good where it belongs.
				if (!code || code.kind !== kind) return json({ error: 'invalid_grant' }, 400);
				codes.delete(form.get('code')!);
				if (code.redirectUri !== form.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
				const challenge = base64url(await sha256(form.get('code_verifier') ?? ''));
				if (challenge !== code.challenge) return json({ error: 'invalid_grant' }, 400);
				return json(await tokens(users.get(code.userId)!, code.nonce, id('family'), kind));
			}
			if (form.get('grant_type') === 'refresh_token') {
				const record = refreshTokens.get(form.get('refresh_token') ?? '');
				if (!record || record.kind !== kind || revokedFamilies.has(record.family)) return json({ error: 'invalid_grant' }, 400);
				if (record.used) {
					if (seconds() - record.used.at <= 30) return json(record.used.answer);
					// Reuse of a rotated token: the whole family is revoked.
					revokedFamilies.add(record.family);
					return json({ error: 'invalid_grant' }, 400);
				}
				const user = users.get(record.userId);
				if (!user || user.status === 'banned') return json({ error: 'invalid_grant' }, 400);
				record.used = { at: seconds(), answer: await tokens(user, undefined, record.family, kind) };
				return json(record.used.answer);
			}
			return json({ error: 'unsupported_grant_type' }, 400);
		}
		if (path === '/auth/v1/oauth/revoke' && method === 'POST') {
			if (!clientOk(headers, environment)) return json({ error: 'invalid_client' }, 401);
			const record = refreshTokens.get(new URLSearchParams(body).get('token') ?? '');
			if (record?.kind === kind) revokedFamilies.add(record.family);
			return new Response(null, { status: 200 });
		}
		if (path === '/v1/me' && method === 'GET') {
			const token = (headers.get('authorization') ?? '').replace('Bearer ', '');
			const claims = JSON.parse(new TextDecoder().decode(fromBase64(token.split('.')[1] ?? ''))) as { iss: string; aud: string; sub: string };
			const user = users.get(claims.sub);
			if (claims.iss !== issuerOf(environment) || claims.aud !== 'authenticated') return problem(401, 'unauthenticated');
			if (!user || user.status === 'banned') return problem(401, 'unauthenticated');
			return json(user);
		}
		if (!path.startsWith('/v1/')) return problem(404, 'not_found');
		if (!keyOk(headers, environment)) return problem(401, 'unauthenticated');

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
			return json({ checkout_url: `${SIGN_IN_URL}/pay/${payment.id}`, expires_at: payment.expires_at, payment }, 201);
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
		if (url.origin !== API_URL && url.origin !== state.apiUrl) throw new TypeError(`unexpected host ${url.origin}`);
		if (state.down) throw new TypeError('fetch failed');
		const body = await request.text();
		const environment = url.pathname.startsWith(`${preview.path}/`) ? preview : production;
		const path = url.pathname.slice(environment.path.length);
		calls.push({ method: request.method, url: request.url, path: path + url.search, headers: request.headers, body });
		return handle(environment, path, request.method, url, request.headers, body);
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
		/** The sign-in host's side of `/oauth/authorize`: the user signs in, the browser is sent back. */
		authorize(location: string, user: MockUser, overrides: { state?: string; error?: string; iss?: string | null } = {}): string {
			const url = new URL(location);
			if (url.origin + url.pathname !== `${SIGN_IN_URL}/oauth/authorize`) throw new Error(`not the authorize endpoint: ${location}`);
			const q = url.searchParams;
			if (q.get('response_type') !== 'code' || q.get('client_id') !== CLIENT_ID) throw new Error('bad authorize request');
			if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) throw new Error('PKCE S256 required');
			if (!q.get('state') || !q.get('nonce')) throw new Error('state and nonce required');
			const back = new URL(q.get('redirect_uri')!);
			// The hostname says whose address it is; a developer's machine is production's unless a preview is named.
			const named = q.get('preview');
			const environment = back.origin === PREVIEW_APP || (back.protocol === 'http:' && named === 'pr-7') ? preview : production;
			if (named !== null && environment !== preview) throw new Error(`the error page: ${back.origin} is not the preview's`);
			back.searchParams.set('state', overrides.state ?? q.get('state')!);
			if (overrides.iss !== null) back.searchParams.set('iss', overrides.iss ?? issuerOf(environment));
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
				scope: q.get('scope') ?? '',
				kind: environment.kind
			});
			back.searchParams.set('code', code);
			return back.href;
		},
		jwt,
		accessToken,
		idToken,
		oldAccessToken,
		refreshToken,
		/**
		 * What an instance of the app that still runs version 0.1 leaves behind: it used this refresh
		 * token at the sign-in host a moment ago.
		 */
		async usedAtSignInHost(token: string, kind: Kind = 'production') {
			const record = refreshTokens.get(token)!;
			const user = users.get(record.userId)!;
			const next = refreshToken(user.id, record.family, record.kind);
			record.used = { at: seconds(), answer: { token_type: 'Bearer', access_token: await oldAccessToken(user, kind), refresh_token: next } };
		},
		rotateSigningKey() {
			production.kid = `rotated-${++counter}`;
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
				environment?: Kind;
				/** Whose key signs it; default the event's environment. */
				signer?: Kind;
			} = {}
		) {
			const environment = options.environment ?? 'production';
			const signer = environments[options.signer ?? environment];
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
			const signature = await crypto.subtle.sign({ name: 'Ed25519' }, signer.webhookKey.privateKey, utf8(`${timestamp}.${body}`));
			const headers: Record<string, string> = {
				'content-type': 'application/json',
				'x-event-id': event.id,
				'x-timestamp': timestamp,
				'x-signature': base64(new Uint8Array(signature))
			};
			if (options.keyId !== null) headers['x-signature-key'] = options.keyId ?? signer.webhookKeyId;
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
