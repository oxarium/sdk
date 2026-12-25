import { beforeEach, describe, expect, it } from 'vitest';
import { fromBase64, text } from '../src/encoding.js';
import { isOxariumError, oxarium, type Oxarium, type OxariumOptions, SESSION_COOKIE } from '../src/index.js';
import { createSealer } from '../src/seal.js';
import {
	API_URL,
	APP,
	CLIENT_ID,
	createMock,
	ISSUER,
	Jar,
	type Mock,
	type MockUser,
	OPTIONS,
	PREVIEW_APP,
	PREVIEW_SECRET_KEY,
	PREVIEW_URL,
	SECRET_KEY,
	SIGN_IN_URL,
	VARIABLES
} from './mock.js';

let mock: Mock;
let ox: Oxarium;
let user: MockUser;

const create = (options: OxariumOptions = {}) => oxarium({ ...OPTIONS, appUrl: APP, fetch: mock.fetch, now: mock.now, ...options });

beforeEach(async () => {
	mock = await createMock();
	user = mock.addUser();
	ox = create();
});

const get = (path: string, jar: Jar, headers: Record<string, string> = {}) =>
	new Request(APP + path, { headers: { cookie: jar.header, ...headers } });

const claimsOf = (token: string) => JSON.parse(text(fromBase64(token.split('.')[1]!))) as Record<string, unknown>;

/** The whole sign-in, as a browser would walk it. */
async function signIn(jar = new Jar(), returnTo?: string): Promise<{ jar: Jar; landed: string }> {
	const started = await ox.auth.login()(get(`/auth/login${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ''}`, jar));
	jar.take(started);
	const back = mock.authorize(started.headers.get('location')!, user);
	const finished = await ox.auth.callback()(get(back.slice(APP.length), jar));
	jar.take(finished);
	expect(finished.status).toBe(302);
	return { jar, landed: finished.headers.get('location')! };
}

describe('sign-in', () => {
	it('sends the browser to the sign-in host with PKCE S256, state and nonce', async () => {
		const response = await ox.auth.login()(get('/auth/login', new Jar()));
		expect(response.status).toBe(302);
		const url = new URL(response.headers.get('location')!);
		expect(url.origin + url.pathname).toBe(`${SIGN_IN_URL}/oauth/authorize`);
		expect(url.searchParams.has('preview')).toBe(false);
		// Nothing has to be asked first.
		expect(mock.calls).toEqual([]);
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			response_type: 'code',
			client_id: CLIENT_ID,
			redirect_uri: `${APP}/auth/callback`,
			code_challenge_method: 'S256',
			scope: 'openid email profile offline_access attributes'
		});
		expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(url.searchParams.get('state')!.length).toBeGreaterThanOrEqual(43);
		expect(url.searchParams.get('nonce')!.length).toBeGreaterThanOrEqual(43);
		const [cookie] = response.headers.getSetCookie();
		expect(cookie).toMatch(/^__Host-oxa_tx=v1\.[^;]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
		// Nothing readable in the cookie: verifier, state and nonce are encrypted.
		expect(cookie).not.toContain(url.searchParams.get('state')!);
	});

	it('completes: session cookie set, user readable, tokens nowhere in clear', async () => {
		const { jar, landed } = await signIn();
		expect(landed).toBe(`${APP}/`);
		expect(jar.names()).toEqual([SESSION_COOKIE]);
		const signed = await ox.auth.requireUser(get('/api/me', jar));
		expect(signed).toMatchObject({
			id: user.id,
			email: 'rani@example.com',
			emailVerified: true,
			name: 'Rani Wijaya',
			attributes: { plan: 'free' },
			environment: 'production',
			sessionId: `sid_${user.id}`
		});
		expect(jar.get(SESSION_COOKIE)).not.toContain(signed.accessToken.split('.')[1]);
	});

	it('returns to a same-origin path only', async () => {
		expect((await signIn(new Jar(), '/projects/42?tab=a')).landed).toBe(`${APP}/projects/42?tab=a`);
		for (const evil of ['https://evil.example', '//evil.example', '/\\evil.example', '/%0d%0aSet-Cookie:x', 'javascript:alert(1)']) {
			const landed = (await signIn(new Jar(), evil)).landed;
			expect(new URL(landed).origin, evil).toBe(APP);
			if (evil !== '/%0d%0aSet-Cookie:x') expect(landed, evil).toBe(`${APP}/`);
		}
	});

	it('refuses a callback with another state, without the cookie, or replayed', async () => {
		const jar = new Jar();
		const started = await ox.auth.login()(get('/auth/login', jar));
		jar.take(started);
		const location = started.headers.get('location')!;

		const forged = await ox.auth.callback()(get(mock.authorize(location, user, { state: 'attacker' }).slice(APP.length), jar));
		expect(forged.status).toBe(400);
		expect(await forged.text()).toContain('invalid_state');

		// Another browser (no transaction cookie) cannot finish the flow: login CSRF.
		const back = mock.authorize(location, user);
		expect((await ox.auth.callback()(get(back.slice(APP.length), new Jar()))).status).toBe(400);

		const ok = await ox.auth.callback()(get(back.slice(APP.length), jar));
		expect(ok.status).toBe(302);
		// The code is single use and the transaction cookie was cleared.
		const again = new Jar();
		again.take(started);
		expect((await ox.auth.callback()(get(back.slice(APP.length), again))).status).toBe(400);
	});

	it('reports a refusal by the user without exchanging anything', async () => {
		const jar = new Jar();
		const started = await ox.auth.login()(get('/auth/login', jar));
		jar.take(started);
		const denied = await ox.auth.callback()(
			get(mock.authorize(started.headers.get('location')!, user, { error: 'access_denied' }).slice(APP.length), jar)
		);
		expect(denied.status).toBe(400);
		expect(await denied.text()).toContain('access_denied');
		expect(mock.state.tokenCalls).toBe(0);
		jar.take(denied);
		expect(jar.names()).toEqual([]);
	});

	it('takes an answer of its own issuer only, an error too, and exchanges nothing otherwise', async () => {
		for (const iss of [SIGN_IN_URL, `${PREVIEW_URL}/auth/v1`, `${ISSUER}/`, API_URL, null]) {
			for (const error of [undefined, 'access_denied']) {
				const jar = new Jar();
				const started = await ox.auth.login()(get('/auth/login', jar));
				jar.take(started);
				const back = mock.authorize(started.headers.get('location')!, user, { iss, error });
				const refused = await ox.auth.callback()(get(back.slice(APP.length), jar));
				expect(refused.status, `${iss} ${error}`).toBe(400);
				expect(await refused.text()).toContain('invalid_issuer');
				jar.take(refused);
				expect(jar.names()).toEqual([]);
			}
		}
		expect(mock.state.tokenCalls).toBe(0);
	});

	it('takes each token in its own place only', async () => {
		type Tokens = Record<string, string>;
		const attempt = async (change: (tokens: Tokens) => Promise<Tokens>) => {
			const mixed = create({
				fetch: async (input, init) => {
					const response = await mock.fetch(input, init);
					if (!String(input).endsWith('/oauth/token')) return response;
					const tokens = (await response.json()) as Tokens;
					return Response.json({ ...tokens, ...(await change(tokens)) });
				}
			});
			const jar = new Jar();
			const started = await mixed.auth.login()(get('/auth/login', jar));
			jar.take(started);
			return mixed.auth.callback()(get(mock.authorize(started.headers.get('location')!, user).slice(APP.length), jar));
		};
		expect((await attempt(async () => ({}))).status).toBe(302);
		// The ID token as the access token, and an access token that carries the nonce as the ID token.
		expect((await attempt(async (tokens) => ({ access_token: tokens.id_token! }))).status).toBe(400);
		const withNonce = async (tokens: Tokens) => ({ id_token: await mock.accessToken(user, { nonce: claimsOf(tokens.id_token!).nonce }) });
		expect((await attempt(withNonce)).status).toBe(400);
		// Another issuer's, for the right audience.
		expect((await attempt(async () => ({ access_token: await mock.accessToken(user, {}, 'preview') }))).status).toBe(400);
	});

	it('refuses an ID token with another nonce', async () => {
		const jar = new Jar();
		const first = await ox.auth.login()(get('/auth/login', jar));
		const second = await ox.auth.login()(get('/auth/login', new Jar()));
		jar.take(first);
		// A code issued for another sign-in attempt (other nonce), delivered with our state.
		const foreign = new URL(mock.authorize(second.headers.get('location')!, user));
		foreign.searchParams.set('state', new URL(first.headers.get('location')!).searchParams.get('state')!);
		const response = await ox.auth.callback()(get(foreign.href.slice(APP.length), jar));
		expect(response.status).toBe(400);
		expect(jar.get(SESSION_COOKIE)).toBeUndefined();
	});
});

describe('session', () => {
	it('signed out: 401 for an API call, a redirect to login for a page', async () => {
		const api = await ox.auth.requireUser(get('/api/me', new Jar())).catch((e: unknown) => e);
		expect(isOxariumError(api, 'signed_out')).toBe(true);
		expect((api as { response: Response }).response.status).toBe(401);
		const page = await ox.auth.requireUser(get('/settings?x=1', new Jar(), { accept: 'text/html' })).catch((e: unknown) => e);
		expect((page as { response: Response }).response.headers.get('location')).toBe('/auth/login?return_to=%2Fsettings%3Fx%3D1');
		expect(await ox.auth.getUser(get('/', new Jar()))).toBeNull();
	});

	it('a cookie sealed with another key, or tampered with, is no session', async () => {
		const { jar } = await signIn();
		const value = jar.get(SESSION_COOKIE)!;
		jar.set(SESSION_COOKIE, value.slice(0, -4) + (value.endsWith('AAAA') ? 'BBBB' : 'AAAA'));
		expect(await ox.auth.getUser(get('/', jar))).toBeNull();

		const other = create({ secretKey: 'oxs_another_key_000000000000000000' });
		const { jar: fresh } = await signIn();
		expect(await other.auth.getUser(get('/', fresh))).toBeNull();
		// The transaction cookie cannot stand in for a session either.
		const started = await ox.auth.login()(get('/auth/login', new Jar()));
		const tx = started.headers.getSetCookie()[0]!.split(';')[0]!.split('=')[1]!;
		const swapped = new Jar();
		swapped.set(SESSION_COOKIE, tx);
		expect(await ox.auth.getUser(get('/', swapped))).toBeNull();
	});

	it('refreshes with rotation when the access token has under a minute left', async () => {
		const { jar } = await signIn();
		const before = jar.get(SESSION_COOKIE);
		mock.advance(600 - 59);
		const request = get('/api/me', jar);
		const signed = await ox.auth.requireUser(request);
		expect(signed.id).toBe(user.id);
		expect(signed.email).toBe('rani@example.com');
		expect(mock.state.tokenCalls).toBe(2);
		const response = ox.auth.respond(request, new Response('ok'));
		jar.take(response);
		expect(jar.get(SESSION_COOKIE)).not.toBe(before);
		expect(response.headers.getSetCookie()[0]).toContain('Max-Age=2592000; HttpOnly; Secure; SameSite=Lax');
		// The new cookie works on, without another refresh.
		await ox.auth.requireUser(get('/api/me', jar));
		expect(mock.state.tokenCalls).toBe(2);
	});

	it('requests arriving together share one refresh (a reused token would revoke the family)', async () => {
		const { jar } = await signIn();
		mock.advance(600);
		const users = await Promise.all([1, 2, 3, 4, 5].map((n) => ox.auth.getUser(get(`/api/${n}`, jar))));
		expect(users.every((u) => u?.id === user.id)).toBe(true);
		expect(mock.state.tokenCalls).toBe(2);
		// A request still carrying the old cookie a moment later gets the same answer.
		mock.advance(5);
		expect((await ox.auth.getUser(get('/late', jar)))?.id).toBe(user.id);
		expect(mock.state.tokenCalls).toBe(2);
	});

	it('a refused refresh signs out and clears the cookie', async () => {
		const { jar } = await signIn();
		mock.users.get(user.id)!.status = 'banned';
		mock.advance(600);
		const request = get('/api/me', jar);
		expect(await ox.auth.getUser(request)).toBeNull();
		jar.take(ox.auth.respond(request, new Response()));
		expect(jar.names()).toEqual([]);
	});

	it('keeps working on a valid access token while the server is unreachable', async () => {
		const { jar } = await signIn();
		mock.advance(600 - 30);
		mock.state.down = true;
		expect((await ox.auth.getUser(get('/', jar)))?.id).toBe(user.id);
		mock.advance(120);
		await expect(ox.auth.getUser(get('/', jar))).rejects.toMatchObject({ code: 'network' });
	});

	it('the platform got another name: a token from before is replaced, nobody signs in again', async () => {
		const { jar } = await signIn();
		mock.state.apiUrl = 'https://shopdata.apps.moved.test';
		const moved = create({ apiUrl: mock.state.apiUrl });
		// The headers alone cannot carry a new cookie: nobody there, and the refresh token is not spent.
		expect(await moved.auth.getUser(new Headers({ cookie: jar.header }))).toBeNull();
		mock.state.down = true;
		const offline = get('/api/me', jar);
		await expect(moved.auth.getUser(offline)).rejects.toMatchObject({ code: 'network' });
		expect(moved.auth.respond(offline, new Response()).headers.getSetCookie()).toEqual([]);
		mock.state.down = false;
		expect(mock.state.tokenCalls).toBe(1);

		const request = get('/api/me', jar);
		expect((await moved.auth.requireUser(request)).id).toBe(user.id);
		jar.take(moved.auth.respond(request, new Response()));
		expect((await moved.auth.requireUser(get('/api/me', jar))).id).toBe(user.id);
		expect((await moved.auth.getUser(new Headers({ cookie: jar.header })))?.id).toBe(user.id);
		expect(mock.state.tokenCalls).toBe(2);
	});

	/** The cookie version 0.1 left: an access token of the sign-in host, and a refresh token. */
	async function oldSession(refreshToken: string, secretKey = SECRET_KEY, environment: 'production' | 'preview' = 'production'): Promise<Jar> {
		const jar = new Jar();
		const session = {
			at: await mock.oldAccessToken(user, environment),
			rt: refreshToken,
			exp: Math.floor(mock.now() / 1000) + 600,
			profile: { email: user.email, email_verified: true }
		};
		jar.set(SESSION_COOKIE, await createSealer(secretKey, 'session').seal(session));
		return jar;
	}

	it('a session of version 0.1 goes on after one refresh', async () => {
		const jar = await oldSession(mock.refreshToken(user.id, 'old', 'production'));
		const request = get('/api/me', jar);
		const signed = await ox.auth.requireUser(request);
		expect(signed).toMatchObject({ id: user.id, email: 'rani@example.com', environment: 'production' });
		expect(claimsOf(signed.accessToken)).toMatchObject({ iss: ISSUER, aud: 'authenticated' });
		jar.take(ox.auth.respond(request, new Response()));
		await ox.auth.requireUser(get('/api/me', jar));
		expect(mock.state.tokenCalls).toBe(1);
	});

	it("a preview's session of version 0.1 is over: its refresh token is unknown at the preview's address", async () => {
		const preview = create({ apiUrl: PREVIEW_URL, secretKey: PREVIEW_SECRET_KEY, appUrl: PREVIEW_APP });
		const jar = await oldSession(mock.refreshToken(user.id, 'old', 'nowhere'), PREVIEW_SECRET_KEY, 'preview');
		const request = new Request(`${PREVIEW_APP}/api/me`, { headers: { cookie: jar.header } });
		expect(await preview.auth.getUser(request)).toBeNull();
		jar.take(preview.auth.respond(request, new Response()));
		expect(jar.names()).toEqual([]);
	});

	it('an answer that was issued elsewhere is refreshed once more', async () => {
		// While the app is deployed, an instance with version 0.1 refreshed this session a moment ago.
		const token = mock.refreshToken(user.id, 'old', 'production');
		await mock.usedAtSignInHost(token);
		const jar = await oldSession(token);
		const requests = [1, 2, 3].map((n) => get(`/api/${n}`, jar));
		const users = await Promise.all(requests.map((request) => ox.auth.requireUser(request)));
		expect(users.map((signed) => claimsOf(signed.accessToken).iss)).toEqual([ISSUER, ISSUER, ISSUER]);
		expect(mock.state.tokenCalls).toBe(2);
		jar.take(ox.auth.respond(requests[0]!, new Response()));
		await ox.auth.requireUser(get('/api/me', jar));
		expect(mock.state.tokenCalls).toBe(2);
	});

	it('only once: a server that goes on naming another issuer is an error, not a loop', async () => {
		const { jar } = await signIn();
		mock.state.apiUrl = 'https://renamed.apps.example.test';
		mock.advance(600);
		await expect(ox.auth.getUser(get('/', jar))).rejects.toMatchObject({ code: 'invalid_token', message: /wrong issuer/ });
		expect(mock.state.tokenCalls).toBe(3);
	});

	it('an ID token is no session', async () => {
		const session = { at: await mock.idToken(user), rt: undefined, exp: Math.floor(mock.now() / 1000) + 600, profile: {} };
		const jar = new Jar();
		jar.set(SESSION_COOKIE, await createSealer(SECRET_KEY, 'session').seal(session));
		expect(await ox.auth.getUser(get('/', jar))).toBeNull();
	});

	it('fresh: true asks the server, so a ban counts at once', async () => {
		const { jar } = await signIn();
		mock.users.get(user.id)!.attributes.plan = 'pro';
		expect((await ox.auth.requireUser(get('/', jar))).attributes.plan).toBe('free');
		expect((await ox.auth.requireUser(get('/', jar), { fresh: true })).attributes.plan).toBe('pro');
		mock.users.get(user.id)!.status = 'banned';
		expect(await ox.auth.getUser(get('/', jar))).not.toBeNull();
		expect(await ox.auth.getUser(get('/', jar), { fresh: true })).toBeNull();
	});

	it('spreads a large session over several cookies and reads it back', async () => {
		mock.users.get(user.id)!.attributes = { blob: 'x'.repeat(1900) };
		const { jar } = await signIn();
		expect(jar.names().sort()).toEqual([SESSION_COOKIE, `${SESSION_COOKIE}.1`]);
		expect(jar.names().every((name) => jar.get(name)!.length <= 3800)).toBe(true);
		expect((await ox.auth.requireUser(get('/', jar))).attributes.blob).toHaveLength(1900);
	});

	it('writes refreshed cookies straight to a Hono-style context', async () => {
		const { jar } = await signIn();
		mock.advance(600);
		const set: string[] = [];
		const context = { req: { raw: get('/', jar) }, header: (_: string, value: string) => set.push(value) };
		expect((await ox.auth.requireUser(context)).id).toBe(user.id);
		expect(set[0]).toMatch(/^__Host-oxa_session=v1\./);
	});

	it('middleware passes through, refreshes, and guards protected paths', async () => {
		const middleware = ox.auth.middleware({ protect: ['/dashboard'] });
		expect((await middleware(get('/', new Jar()))).headers.get('x-middleware-next')).toBe('1');
		const turned = await middleware(get('/dashboard/x', new Jar(), { accept: 'text/html' }));
		expect(turned.headers.get('location')).toBe('/auth/login?return_to=%2Fdashboard%2Fx');
		expect((await middleware(get('/dashboardx', new Jar()))).headers.get('x-middleware-next')).toBe('1');
		const { jar } = await signIn();
		mock.advance(600);
		const passed = await middleware(get('/dashboard', jar));
		expect(passed.headers.get('x-middleware-next')).toBe('1');
		expect(passed.headers.getSetCookie()[0]).toMatch(/^__Host-oxa_session=/);
	});
});

describe('Next.js: the proxy refreshes, server components read', () => {
	/** The request the page sees: Next.js keeps only the listed headers, with the forwarded values. */
	function forwardedHeaders(response: Response): Headers {
		const out = new Headers();
		for (const name of (response.headers.get('x-middleware-override-headers') ?? '').split(',').filter(Boolean)) {
			out.set(name, response.headers.get(`x-middleware-request-${name}`)!);
		}
		return out;
	}

	it('forwards nothing while the session is fresh', async () => {
		const { jar } = await signIn();
		const passed = await ox.auth.middleware()(get('/', jar));
		expect(passed.headers.get('x-middleware-next')).toBe('1');
		expect(passed.headers.has('x-middleware-override-headers')).toBe(false);
		expect(passed.headers.getSetCookie()).toEqual([]);
	});

	it('hands the refreshed session to the page of the same request, and to the browser', async () => {
		const { jar } = await signIn();
		const before = jar.get(SESSION_COOKIE);
		mock.advance(600);
		const refreshes = () => mock.calls.filter((call) => call.path === '/auth/v1/oauth/token').length;
		const count = refreshes();
		const passed = await ox.auth.middleware()(get('/', jar, { accept: 'text/html', 'x-other': 'kept' }));
		expect(refreshes()).toBe(count + 1);

		// The page reads the new session from the forwarded headers, without another refresh.
		const seen = forwardedHeaders(passed);
		expect(seen.get('x-other')).toBe('kept');
		expect(seen.get('cookie')).not.toContain(before);
		const user = await ox.auth.getUser(seen);
		expect(user?.email).toBe('rani@example.com');
		expect(refreshes()).toBe(count + 1);

		// The browser gets the same cookie the page saw.
		jar.take(passed);
		expect(jar.get(SESSION_COOKIE)).not.toBe(before);
		expect(seen.get('cookie')).toContain(`${SESSION_COOKIE}=${jar.get(SESSION_COOKIE)}`);
	});

	it('never refreshes from headers alone: the refresh token would be lost', async () => {
		const { jar } = await signIn();
		const headers = () => new Headers({ cookie: jar.header });
		expect((await ox.auth.getUser(headers()))?.email).toBe('rani@example.com');
		const tokenCalls = () => mock.calls.filter((call) => call.path === '/auth/v1/oauth/token').length;
		const count = tokenCalls();
		// Close to expiry: still the same user, and no call to the server.
		mock.advance(560);
		expect(await ox.auth.getUser(headers())).not.toBeNull();
		// Expired and no proxy in front: signed out for this render, the session is untouched.
		mock.advance(600);
		expect(await ox.auth.getUser(headers())).toBeNull();
		expect(tokenCalls()).toBe(count);
		expect(await ox.auth.getUser(get('/', jar))).not.toBeNull();
	});

	it('forwards a cleared cookie when the session cannot be refreshed', async () => {
		const { jar } = await signIn();
		await ox.auth.logout()(new Request(`${APP}/auth/logout`, { method: 'POST', headers: { cookie: jar.header, origin: APP } }));
		mock.advance(600);
		const passed = await ox.auth.middleware()(get('/', jar));
		expect(forwardedHeaders(passed).get('cookie') ?? '').not.toContain(SESSION_COOKIE);
		expect(await ox.auth.getUser(forwardedHeaders(passed))).toBeNull();
	});
});

describe('sign-out', () => {
	const post = (jar: Jar, headers: Record<string, string> = {}) =>
		new Request(`${APP}/auth/logout`, { method: 'POST', headers: { cookie: jar.header, origin: APP, ...headers } });

	it('revokes the refresh token, clears the cookie and ends the SSO session', async () => {
		const { jar } = await signIn();
		const response = await ox.auth.logout()(post(jar));
		expect(response.status).toBe(303);
		const end = new URL(response.headers.get('location')!);
		expect(end.origin + end.pathname).toBe(`${SIGN_IN_URL}/logout`);
		expect(end.searchParams.get('post_logout_redirect_uri')).toBe(`${APP}/`);
		expect(mock.calls.at(-1)).toMatchObject({ method: 'POST', path: '/auth/v1/oauth/revoke' });
		const stale = new Jar();
		stale.set(SESSION_COOKIE, jar.get(SESSION_COOKIE)!);
		jar.take(response);
		expect(jar.names()).toEqual([]);
		// A copy of the old cookie cannot be refreshed any more.
		mock.advance(600);
		expect(await ox.auth.getUser(get('/', stale))).toBeNull();
	});

	it('only by POST from the app itself', async () => {
		const { jar } = await signIn();
		expect((await ox.auth.logout()(get('/auth/logout', jar))).status).toBe(405);
		expect((await ox.auth.logout()(post(jar, { origin: 'https://evil.example' }))).status).toBe(403);
		expect(await ox.auth.getUser(get('/', jar))).not.toBeNull();
	});
});

describe('a preview, at an address of its own', () => {
	it('signs in, refreshes, asks and signs out below its path, and nowhere else', async () => {
		const preview = create({ apiUrl: PREVIEW_URL, secretKey: PREVIEW_SECRET_KEY, appUrl: PREVIEW_APP, environment: 'preview' });
		const jar = new Jar();
		const visit = (path: string, init: RequestInit = {}) =>
			new Request(PREVIEW_APP + path, { ...init, headers: { cookie: jar.header, origin: PREVIEW_APP } });

		const started = await preview.auth.login()(visit('/auth/login'));
		jar.take(started);
		// Its hostname says which environment it is.
		const location = started.headers.get('location')!;
		expect(location.startsWith(`${SIGN_IN_URL}/oauth/authorize?response_type=code&`)).toBe(true);
		jar.take(await preview.auth.callback()(visit(mock.authorize(location, user).slice(PREVIEW_APP.length))));
		expect((await preview.auth.requireUser(visit('/'))).environment).toBe('preview');

		mock.advance(600);
		const later = visit('/');
		const signed = await preview.auth.requireUser(later, { fresh: true });
		expect(claimsOf(signed.accessToken).iss).toBe(`${PREVIEW_URL}/auth/v1`);
		jar.take(preview.auth.respond(later, new Response()));

		expect((await preview.users.list({ email: user.email })).data).toHaveLength(1);
		const { body, headers } = await mock.webhook('user.updated', { user: { id: user.id } }, { environment: 'preview' });
		expect((await preview.webhooks.verify(body, headers)).environment).toBe('preview');
		expect((await preview.auth.logout()(visit('/auth/logout', { method: 'POST' }))).status).toBe(303);

		expect(mock.calls.map((call) => call.path)).toEqual([
			'/auth/v1/oauth/token',
			'/auth/v1/.well-known/jwks.json',
			'/auth/v1/oauth/token',
			'/v1/me',
			'/v1/users?email=rani%40example.com',
			'/.well-known/oxarium-webhook-keys',
			'/auth/v1/oauth/revoke'
		]);
		expect(mock.calls.every((call) => call.url === PREVIEW_URL + call.path)).toBe(true);
	});
});

describe("a developer's machine", () => {
	const local = (options: OxariumOptions = {}) => create({ appUrl: undefined, env: {}, ...options });
	const visit = (path: string, jar = new Jar(), host = 'localhost') => new Request(`http://${host}:3000${path}`, { headers: { cookie: jar.header } });
	const asked = () => mock.calls.filter((call) => call.path === '/auth/v1/.well-known/openid-configuration').length;

	it('signs in at the environment whose address it has', async () => {
		const environments = [
			['production', API_URL, SECRET_KEY, null],
			['preview', PREVIEW_URL, PREVIEW_SECRET_KEY, 'pr-7']
		] as const;
		for (const [environment, apiUrl, secretKey, named] of environments) {
			const app = local({ apiUrl, secretKey });
			const jar = new Jar();
			const started = await app.auth.login()(visit('/auth/login'));
			jar.take(started);
			// The server's address as it is, with the preview it names, and ours after it.
			const location = new URL(started.headers.get('location')!);
			expect(location.searchParams.get('preview')).toBe(named);
			expect(location.searchParams.get('redirect_uri')).toBe('http://localhost:3000/auth/callback');
			const finished = await app.auth.callback()(visit(mock.authorize(location.href, user).slice('http://localhost:3000'.length), jar));
			expect(finished.headers.get('location')).toBe('http://localhost:3000/');
			jar.take(finished);
			expect((await app.auth.requireUser(visit('/', jar))).environment).toBe(environment);
		}
	});

	it('asks for the page once, and again after a failure', async () => {
		const app = local();
		mock.state.down = true;
		await expect(app.auth.login()(visit('/auth/login'))).rejects.toMatchObject({ code: 'network' });
		mock.state.down = false;
		for (const host of ['localhost', '127.0.0.1', '[::1]']) expect((await app.auth.login()(visit('/auth/login', new Jar(), host))).status).toBe(302);
		expect(asked()).toBe(1);
	});

	it('goes nowhere on the word of another issuer', async () => {
		mock.state.apiUrl = 'https://renamed.apps.example.test';
		await expect(local().auth.login()(visit('/auth/login'))).rejects.toMatchObject({ code: 'configuration', message: /renamed\.apps/ });
	});
});

describe('tokens for the app itself', () => {
	it('verifyToken takes an access token of this environment, and no ID token', async () => {
		expect((await ox.verifyToken(await mock.accessToken(user))).sub).toBe(user.id);
		for (const token of [mock.idToken(user), mock.oldAccessToken(user), mock.accessToken(user, {}, 'preview')]) {
			await expect(ox.verifyToken(await token)).rejects.toMatchObject({ code: 'invalid_token' });
		}
	});
});

describe('configuration', () => {
	it('reads the variables every deployed app has', () => {
		const given = (variables: Record<string, string>) => () => oxarium({ env: { ...VARIABLES, ...variables } });
		expect(given({})).not.toThrow();
		expect(given({ OXARIUM_API_URL: `${PREVIEW_URL}/` })).not.toThrow();
		expect(given({ OXARIUM_API_URL: 'http://shopdata.apps.example.test' })).toThrow(/https/);
		expect(given({ OXARIUM_API_URL: 'http://127.0.0.1.example.test' })).toThrow(/https/);
		expect(given({ OXARIUM_API_URL: `${API_URL}?x=1` })).toThrow(/query/);
		expect(given({ OXARIUM_API_URL: 'https://a:b@shopdata.apps.example.test' })).toThrow(/login/);
		expect(given({ OXARIUM_SIGN_IN_URL: `${SIGN_IN_URL}/path` })).toThrow(/origin/);
		expect(given({ OXARIUM_CLIENT_ID: '' })).toThrow(/OXARIUM_CLIENT_ID/);
	});

	it('on an older server, or in an app from before, names the variable and what to do', () => {
		// The old issuer is there, and is taken for nothing.
		const before = { OXARIUM_AUTH_ISSUER: SIGN_IN_URL, OXARIUM_CLIENT_ID: CLIENT_ID, OXARIUM_SECRET_KEY: SECRET_KEY };
		expect(() => oxarium({ env: before })).toThrow(/^OXARIUM_API_URL is not set.*0\.1\.0-rc\.4.*deployed again$/);
		expect(() => oxarium({ env: { ...before, OXARIUM_API_URL: API_URL } })).toThrow(/^OXARIUM_SIGN_IN_URL is not set.*0\.1\.0-rc\.4/);
	});

	it('says which variable is missing when a server call needs the secret key', async () => {
		const keyless = oxarium({ ...OPTIONS, secretKey: undefined, fetch: mock.fetch, env: {} });
		await expect(keyless.users.get(user.id)).rejects.toMatchObject({ code: 'configuration', message: /OXARIUM_SECRET_KEY/ });
	});
});
