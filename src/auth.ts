import { type Config, isLoopback, requireSecretKey } from './config.js';
import { applySetCookies, chunked, clearChunked, cookie, readChunked, readCookies } from './cookies.js';
import { base64, base64url, fromBase64, randomToken, sha256, text, timingSafeEqual, utf8 } from './encoding.js';
import { OxariumError } from './errors.js';
import { api, fail, send } from './http.js';
import { ACCESS_AUDIENCE, type JwtClaims, type TokenCheck } from './jwt.js';
import { createSealer, type Sealer } from './seal.js';
import type { UserRecord } from './types.js';

export const SESSION_COOKIE = '__Host-oxa_session';
export const TRANSACTION_COOKIE = '__Host-oxa_tx';

/** Sliding lifetime of the refresh token (30 days): the cookie lives as long. */
const SESSION_MAX_AGE = 30 * 24 * 3600;
const TRANSACTION_MAX_AGE = 600;
/** The access token is replaced when it has less than this left. */
const REFRESH_BEFORE = 60;
/** How long the answer of a refresh is shared with requests that still carry the old cookie. */
const REFRESH_SHARE = 30_000;

/** A Web `Request`, or a framework context that carries one (Hono's `c`). */
export type RequestLike = Request | { req: { raw: Request }; header?: unknown };
/**
 * The headers of the request alone, as a Next.js server component has them (`await headers()`).
 * Reading a user from them never refreshes the session: nothing could carry the new cookie
 * back to the browser, and the rotated refresh token would be lost.
 */
export type HeadersLike = Pick<Headers, 'get'>;

export interface User {
	id: string;
	email: string | undefined;
	emailVerified: boolean;
	name: string | undefined;
	picture: string | undefined;
	/** Attributes marked `include_in_session` (all visible ones after `fresh: true`). */
	attributes: Record<string, unknown>;
	sessionId: string | undefined;
	/** `production` or `preview`. */
	environment: string | undefined;
	scopes: string[];
	/** For calls to your own services that verify Oxarium tokens. Never send it to a browser. */
	accessToken: string;
	/** Ledger balances by name, read once per request on first use: `(await user.balances).credits`. */
	readonly balances: Promise<Record<string, number>>;
}

interface Profile {
	email?: string;
	email_verified?: boolean;
	name?: string;
	picture?: string;
}

interface Session {
	at: string;
	rt: string | undefined;
	/** Expiry of the access token, Unix seconds. */
	exp: number;
	profile: Profile;
}

interface Transaction {
	state: string;
	nonce: string;
	verifier: string;
	returnTo: string;
	redirectUri: string;
}

interface TokenResponse {
	access_token?: string;
	id_token?: string;
	refresh_token?: string;
	expires_in?: number;
	token_type?: string;
}

export interface LoginOptions {
	/** `login`: ask for credentials even with a session on the sign-in host. */
	prompt?: 'login' | 'none';
	loginHint?: string;
}

export interface Auth {
	/** `GET /auth/login`: redirects to the sign-in host. `?return_to=/path` comes back after. */
	login(options?: LoginOptions): (input: RequestLike) => Promise<Response>;
	/** `GET /auth/callback`: checks state, exchanges the code, sets the session cookie. */
	callback(): (input: RequestLike) => Promise<Response>;
	/** `POST /auth/logout`: revokes the refresh token, clears the cookie, ends the SSO session. */
	logout(): (input: RequestLike) => Promise<Response>;
	/**
	 * The signed-in user, or `null`. Given only headers (a Next.js server component:
	 * `getUser(await headers())`) it reads the session without refreshing it; the proxy
	 * (`middleware()`) keeps it fresh in front of the page.
	 */
	getUser(input: RequestLike | HeadersLike, options?: { fresh?: boolean }): Promise<User | null>;
	/**
	 * The signed-in user. Signed out: throws an `OxariumError` (`signed_out`) whose `response`
	 * is a 401 for API calls and a redirect to the login route for page loads.
	 * `fresh: true` asks the server, so a ban or sign-out counts at once.
	 */
	requireUser(input: RequestLike | HeadersLike, options?: { fresh?: boolean }): Promise<User>;
	/**
	 * Adds the cookies a refresh produced during this request to its response. Needed with
	 * plain `Request`/`Response`; a Hono context gets them by itself.
	 */
	respond(input: RequestLike, response: Response): Response;
	/**
	 * Next.js proxy (`proxy.js`; `middleware.js` before Next.js 16): keeps the session fresh on
	 * every matched request, hands the refreshed cookie to the page that renders in the same
	 * request, and turns signed-out visitors away from `protect`ed paths.
	 */
	middleware(options?: { protect?: string[] | ((pathname: string) => boolean) }): (request: Request) => Promise<Response>;
}

/**
 * Whether this token has another issuer: the platform had another name then, or the token is from
 * version 0.1 of this package, when the workspace issued them. Read without a check, which is enough
 * to ask for a new one: the token comes from our own sealed cookie, or from the server.
 */
function issuedElsewhere(token: string, issuer: string): boolean {
	try {
		const claims = JSON.parse(text(fromBase64(token.split('.')[1] ?? ''))) as { iss?: unknown };
		return typeof claims.iss === 'string' && claims.iss !== issuer;
	} catch {
		return false;
	}
}

const headersOnly = (input: RequestLike | HeadersLike): input is HeadersLike =>
	!(input instanceof Request) && !('req' in input) && typeof (input as HeadersLike).get === 'function';
const toRequest = (input: RequestLike | HeadersLike): Request => {
	if (input instanceof Request) return input;
	if (headersOnly(input)) return new Request('http://localhost/', { headers: { cookie: input.get('cookie') ?? '' } });
	return input.req.raw;
};

/**
 * Where to return to: a path of this app, or a URL on one of the `origins` given. Anything else
 * becomes the fallback.
 */
export function safeReturnTo(value: string | null, fallback: string, origins: string[] = []): string {
	if (!value || value.length > 2048) return fallback;
	if (/^https?:\/\//i.test(value) && !/[\u0000-\u001f\u007f\\]/.test(value)) {
		try {
			const url = new URL(value);
			return origins.includes(url.origin) && !url.username && !url.password ? url.href : fallback;
		} catch {
			return fallback;
		}
	}
	if (!value.startsWith('/') || value.startsWith('//')) return fallback;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
	try {
		const probe = 'https://oxarium.invalid';
		const url = new URL(value, probe);
		if (url.origin !== probe) return fallback;
		const path = url.pathname + url.search + url.hash;
		return path.startsWith('//') ? fallback : path;
	} catch {
		return fallback;
	}
}

export function createAuth(
	config: Config,
	check: TokenCheck,
	balances: (userId: string) => Promise<Record<string, number>>
): Auth {
	let sealers: { session: Sealer; transaction: Sealer } | undefined;
	const seal = () => {
		const key = requireSecretKey(config);
		return (sealers ??= {
			session: createSealer(key, 'session'),
			transaction: createSealer(key, 'transaction')
		});
	};

	/** Cookies to set on the response of a request, when it has no response to write to yet. */
	const pending = new WeakMap<Request, string[]>();
	function setCookies(input: RequestLike | HeadersLike, values: string[]): void {
		// Headers alone have no response: the browser keeps what it has.
		if (headersOnly(input)) return;
		const context = input as { header?: (name: string, value: string, options?: { append?: boolean }) => void };
		if (!(input instanceof Request) && typeof context.header === 'function') {
			for (const value of values) context.header('set-cookie', value, { append: true });
			return;
		}
		const request = toRequest(input);
		pending.set(request, [...(pending.get(request) ?? []), ...values]);
	}

	const appUrl = (request: Request): string => config.appUrl ?? new URL(request.url).origin;
	/** A path of this app, or a URL that `safeReturnTo` or the configuration already allowed. */
	const absolute = (request: Request, target: string): string => (target.startsWith('/') ? appUrl(request) + target : target);
	const now = () => Math.floor(config.now() / 1000);

	/** A form posted to the issuer as this client. */
	async function oauth(path: 'token' | 'revoke', parameters: Record<string, string>): Promise<Response> {
		const form = (value: string) => encodeURIComponent(value).replace(/%20/g, '+');
		return send(config, `${config.issuer}/oauth/${path}`, {
			method: 'POST',
			headers: {
				accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded',
				authorization: `Basic ${base64(utf8(`${form(config.clientId)}:${form(requireSecretKey(config))}`))}`
			},
			body: new URLSearchParams(parameters).toString()
		});
	}

	async function token(parameters: Record<string, string>): Promise<TokenResponse> {
		const response = await oauth('token', parameters);
		if (!response.ok) return fail(response);
		return (await response.json()) as TokenResponse;
	}

	async function sessionCookies(session: Session, previous: Map<string, string>): Promise<string[]> {
		return chunked(SESSION_COOKIE, await seal().session.seal(session), SESSION_MAX_AGE, previous);
	}

	/** One use of the refresh token. `null`: refused (revoked, expired, reused), so signed out. */
	async function renew(session: Session): Promise<Session | null> {
		try {
			const tokens = await token({ grant_type: 'refresh_token', refresh_token: session.rt! });
			return tokens.access_token ? { ...session, at: tokens.access_token, rt: tokens.refresh_token ?? session.rt } : null;
		} catch (error) {
			if (error instanceof OxariumError && error.status >= 400 && error.status < 500 && error.status !== 429) {
				return null;
			}
			// Anything else: the caller decides.
			throw error;
		}
	}

	// One refresh per refresh token: the token is rotated on use, and a second use of the old
	// one revokes the whole family. Requests arriving together share one answer.
	const refreshes = new Map<string, { result: Promise<Session | null>; at: number }>();
	function refresh(session: Session): Promise<Session | null> {
		const key = session.rt!;
		const known = refreshes.get(key);
		if (known) return known.result;
		const result = (async (): Promise<Session | null> => {
			let renewed = await renew(session);
			// A refresh token used twice within half a minute gets the first answer again. If an instance of
			// the app with another issuer asked first, only the refresh token in it is of use here.
			if (renewed && issuedElsewhere(renewed.at, config.issuer)) renewed = await renew(renewed);
			return renewed && { ...renewed, exp: (await check(renewed.at, ACCESS_AUDIENCE)).exp };
		})();
		refreshes.set(key, { result, at: config.now() });
		result.catch(() => refreshes.delete(key));
		for (const [old, entry] of refreshes) {
			if (config.now() - entry.at > REFRESH_SHARE) refreshes.delete(old);
		}
		return result;
	}

	async function current(input: RequestLike | HeadersLike): Promise<{ session: Session; claims: JwtClaims } | null> {
		const request = toRequest(input);
		const cookies = readCookies(request.headers.get('cookie'));
		let session = await seal().session.open<Session>(readChunked(SESSION_COOKIE, cookies));
		if (!session || typeof session.at !== 'string') return null;

		// A server that got a domain, a restored one, or a session from version 0.1: the refresh token goes
		// on at the new address, the access token does not. Nobody signs in again for that.
		const elsewhere = issuedElsewhere(session.at, config.issuer);
		if ((elsewhere || session.exp - now() < REFRESH_BEFORE) && session.rt && !headersOnly(input)) {
			let renewed: Session | null;
			try {
				renewed = await refresh(session);
			} catch (error) {
				// The server is unreachable: the access token still stands while it is valid.
				if (elsewhere || session.exp <= now()) throw error;
				renewed = session;
			}
			if (!renewed) {
				setCookies(input, clearChunked(SESSION_COOKIE, cookies));
				return null;
			}
			if (renewed !== session) {
				session = renewed;
				setCookies(input, await sessionCookies(session, cookies));
			}
		}
		try {
			return { session, claims: await check(session.at, ACCESS_AUDIENCE) };
		} catch (error) {
			if (error instanceof OxariumError && error.code === 'invalid_token') {
				setCookies(input, clearChunked(SESSION_COOKIE, cookies));
				return null;
			}
			throw error;
		}
	}

	function toUser(session: Session, claims: JwtClaims, record?: UserRecord): User {
		const attrs = claims.attrs && typeof claims.attrs === 'object' ? (claims.attrs as Record<string, unknown>) : {};
		let lazy: Promise<Record<string, number>> | undefined;
		return {
			id: claims.sub,
			email: record?.email ?? session.profile.email,
			emailVerified: record?.email_verified ?? session.profile.email_verified ?? false,
			name: record?.name ?? session.profile.name,
			picture: record?.picture ?? session.profile.picture,
			attributes: record?.attributes ?? attrs,
			sessionId: typeof claims.sid === 'string' ? claims.sid : undefined,
			environment: typeof claims.env === 'string' ? claims.env : undefined,
			scopes: typeof claims.scope === 'string' ? claims.scope.split(' ').filter(Boolean) : [],
			accessToken: session.at,
			get balances() {
				return (lazy ??= balances(claims.sub));
			}
		};
	}

	function signedOut(request: Request): OxariumError {
		const page = request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
		const url = new URL(request.url);
		const response = page
			? redirect(`${config.routes.login}?return_to=${encodeURIComponent(url.pathname + url.search)}`)
			: new Response(
					JSON.stringify({ type: 'about:blank', title: 'Not signed in', status: 401, code: 'unauthenticated' }),
					{ status: 401, headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' } }
				);
		return new OxariumError('signed_out', 'not signed in', { status: 401, response });
	}

	/**
	 * Where a sign-in starts. An app's hostname says which environment it is; a developer's machine
	 * has none, so there the server says where to go, and its address is used with the query it has.
	 */
	let discovered: Promise<string> | undefined;
	async function authorizationEndpoint(app: string): Promise<URL> {
		if (!isLoopback(new URL(app))) return new URL(`${config.signInUrl}/oauth/authorize`);
		discovered ??= discover().catch((error: unknown) => {
			discovered = undefined;
			throw error;
		});
		return new URL(await discovered);
	}

	async function discover(): Promise<string> {
		const response = await send(config, `${config.issuer}/.well-known/openid-configuration`, {
			headers: { accept: 'application/json' }
		});
		if (!response.ok) return fail(response);
		const found = (await response.json()) as { issuer?: string; authorization_endpoint?: string };
		if (found.issuer !== config.issuer || !found.authorization_endpoint) {
			throw new OxariumError('configuration', `the server names ${found.issuer} as the issuer, not ${config.issuer}`);
		}
		return found.authorization_endpoint;
	}

	const auth: Auth = {
		login(options = {}) {
			return async (input) => {
				const request = toRequest(input);
				const url = new URL(request.url);
				const transaction: Transaction = {
					state: randomToken(),
					nonce: randomToken(),
					verifier: randomToken(48),
					returnTo: safeReturnTo(url.searchParams.get('return_to'), config.routes.home, config.webOrigins),
					redirectUri: appUrl(request) + config.routes.callback
				};
				const authorize = await authorizationEndpoint(appUrl(request));
				const parameters: Record<string, string> = {
					response_type: 'code',
					client_id: config.clientId,
					redirect_uri: transaction.redirectUri,
					scope: config.scopes.join(' '),
					state: transaction.state,
					nonce: transaction.nonce,
					code_challenge: base64url(await sha256(transaction.verifier)),
					code_challenge_method: 'S256',
					...(options.prompt ? { prompt: options.prompt } : {}),
					...(options.loginHint ? { login_hint: options.loginHint } : {})
				};
				for (const [name, value] of Object.entries(parameters)) authorize.searchParams.set(name, value);
				return redirect(authorize.href, [
					cookie(TRANSACTION_COOKIE, await seal().transaction.seal(transaction), TRANSACTION_MAX_AGE)
				]);
			};
		},

		callback() {
			return async (input) => {
				const request = toRequest(input);
				const url = new URL(request.url);
				const cookies = readCookies(request.headers.get('cookie'));
				const clear = cookie(TRANSACTION_COOKIE, '', 0);
				const failed = (code: string) =>
					new Response(`Sign-in did not complete (${code}). Start again at ${config.routes.login}\n`, {
						status: 400,
						headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': clear }
					});

				const transaction = await seal().transaction.open<Transaction>(cookies.get(TRANSACTION_COOKIE));
				const state = url.searchParams.get('state') ?? '';
				// Without the cookie of the browser that started the flow, or with another state,
				// this answer is not ours to take (login CSRF).
				if (!transaction || !state || !timingSafeEqual(state, transaction.state)) return failed('invalid_state');
				// The page is on another host than the issuer, so an answer says whose it is (RFC 9207). A code
				// of another issuer, or of nobody, goes nowhere; its error says nothing about this sign-in either.
				if (url.searchParams.get('iss') !== config.issuer) return failed('invalid_issuer');
				const refused = url.searchParams.get('error');
				if (refused) return failed(/^[a-z_]{1,40}$/.test(refused) ? refused : 'sign_in_failed');
				const code = url.searchParams.get('code');
				if (!code) return failed('sign_in_failed');

				let session: Session;
				try {
					const tokens = await token({
						grant_type: 'authorization_code',
						code,
						redirect_uri: transaction.redirectUri,
						code_verifier: transaction.verifier
					});
					if (!tokens.access_token || !tokens.id_token) return failed('sign_in_failed');
					const [id, access] = await Promise.all([
						check(tokens.id_token, config.clientId),
						check(tokens.access_token, ACCESS_AUDIENCE)
					]);
					if (typeof id.nonce !== 'string' || !timingSafeEqual(id.nonce, transaction.nonce)) {
						return failed('invalid_state');
					}
					if (id.sub !== access.sub) return failed('sign_in_failed');
					const string = (value: unknown) => (typeof value === 'string' ? value : undefined);
					session = {
						at: tokens.access_token,
						rt: tokens.refresh_token,
						exp: access.exp,
						profile: {
							email: string(id.email),
							email_verified: id.email_verified === true,
							name: string(id.name),
							picture: string(id.picture)
						}
					};
				} catch (error) {
					if (error instanceof OxariumError && error.code === 'configuration') throw error;
					return failed(error instanceof OxariumError && error.code === 'network' ? 'network' : 'sign_in_failed');
				}
				return redirect(absolute(request, transaction.returnTo), [clear, ...(await sessionCookies(session, cookies))]);
			};
		},

		logout() {
			return async (input) => {
				const request = toRequest(input);
				if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
				// A form on another site must not be able to sign the user out.
				const origin = request.headers.get('origin');
				const site = request.headers.get('sec-fetch-site');
				if ((origin && origin !== appUrl(request) && !config.webOrigins.includes(origin)) || (!origin && site && site !== 'same-origin' && site !== 'none')) {
					return new Response(null, { status: 403 });
				}
				const cookies = readCookies(request.headers.get('cookie'));
				const session = await seal().session.open<Session>(readChunked(SESSION_COOKIE, cookies));
				if (session?.rt) {
					// Best effort: the cookie is cleared whatever the server answers.
					await oauth('revoke', { token: session.rt, token_type_hint: 'refresh_token' }).catch(() => undefined);
				}
				const end = new URL(`${config.signInUrl}/logout`);
				end.search = new URLSearchParams({
					client_id: config.clientId,
					post_logout_redirect_uri: absolute(request, config.routes.home)
				}).toString();
				return redirect(end.href, clearChunked(SESSION_COOKIE, cookies), 303);
			};
		},

		async getUser(input, options = {}) {
			const found = await current(input);
			if (!found) return null;
			if (!options.fresh) return toUser(found.session, found.claims);
			try {
				const record = await api<UserRecord>(config, 'GET', '/v1/me', { bearer: found.session.at });
				return toUser(found.session, found.claims, record);
			} catch (error) {
				if (error instanceof OxariumError && (error.status === 401 || error.status === 403)) {
					setCookies(input, clearChunked(SESSION_COOKIE, readCookies(toRequest(input).headers.get('cookie'))));
					return null;
				}
				throw error;
			}
		},

		async requireUser(input, options) {
			const user = await auth.getUser(input, options);
			if (!user) throw signedOut(toRequest(input));
			return user;
		},

		respond(input, response) {
			const cookies = pending.get(toRequest(input));
			if (!cookies?.length) return response;
			const out = new Response(response.body, response);
			for (const value of cookies) out.headers.append('set-cookie', value);
			return out;
		},

		middleware(options = {}) {
			const guarded = (pathname: string) =>
				typeof options.protect === 'function'
					? options.protect(pathname)
					: (options.protect ?? []).some((prefix) => pathname === prefix || pathname.startsWith(`${prefix.replace(/\/$/, '')}/`));
			return async (request) => {
				const user = await auth.getUser(request);
				if (!user && guarded(new URL(request.url).pathname)) return auth.respond(request, signedOut(request).response!);
				// What NextResponse.next() sends: continue to the route.
				const headers = new Headers({ 'x-middleware-next': '1' });
				const refreshed = pending.get(request);
				if (refreshed?.length) {
					// What NextResponse.next({ request: { headers } }) sends: the page rendered by this
					// same request reads the refreshed session instead of the one the browser sent.
					const forwarded = new Headers(request.headers);
					forwarded.set('cookie', applySetCookies(request.headers.get('cookie'), refreshed));
					const names: string[] = [];
					for (const [name, value] of forwarded) {
						headers.set(`x-middleware-request-${name}`, value);
						names.push(name);
					}
					headers.set('x-middleware-override-headers', names.join(','));
				}
				return auth.respond(request, new Response(null, { headers }));
			};
		}
	};
	return auth;
}

function redirect(location: string, cookies: string[] = [], status = 302): Response {
	const headers = new Headers({ location, 'cache-control': 'no-store' });
	for (const value of cookies) headers.append('set-cookie', value);
	return new Response(null, { status, headers });
}
