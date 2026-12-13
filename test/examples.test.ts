import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_ID, createMock, ISSUER, Jar, type Mock, type MockUser, SECRET_KEY } from './mock.js';

// The example apps in `examples/`, run as they are against the in-process sign-in host. Each
// is reduced to one function from a Request to a Response; the scenario is the same for both.
type App = (request: Request) => Response | Promise<Response>;
interface Example {
	name: string;
	/** The page the browser is on. */
	page: string;
	origin: string;
	/** Where the app mounts its routes: the Hono API answers under `/api` of the page's hostname. */
	base: string;
	me: string;
	report: string;
	load(): Promise<App>;
}

/** The examples are plain JavaScript, as the templates are: imported untyped. */
const example = <T>(path: string): Promise<T> => import(/* @vite-ignore */ new URL(`../examples/${path}`, import.meta.url).href) as Promise<T>;

const NEXT = 'https://next.example.test';
const WEB = 'https://app.example.test';

const examples: Example[] = [
	{
		name: 'nextjs',
		page: `${NEXT}/`,
		origin: NEXT,
		base: '',
		me: '/api/me',
		report: '/api/report',
		async load() {
			// What the Next.js router does with `app/**/route.js`.
			const routes: Record<string, Record<string, App>> = {
				'/auth/login': await example('nextjs/app/auth/login/route.js'),
				'/auth/callback': await example('nextjs/app/auth/callback/route.js'),
				'/auth/logout': await example('nextjs/app/auth/logout/route.js'),
				'/billing/checkout': await example('nextjs/app/billing/checkout/route.js'),
				'/api/me': await example('nextjs/app/api/me/route.js'),
				'/api/report': await example('nextjs/app/api/report/route.js')
			};
			const { proxy } = await example<{ proxy: App }>('nextjs/proxy.js');
			const { loadMe } = await example<{ loadMe: (headers: Headers) => Promise<unknown> }>('nextjs/lib/me.js');
			// What Next.js does with `proxy.js`: it runs first; the route or page then sees the
			// request headers it forwarded, and its cookies are added to the answer.
			return async (request) => {
				const passed = await proxy(request);
				if (passed.headers.get('x-middleware-next') !== '1') return passed;
				const override = passed.headers.get('x-middleware-override-headers');
				const headers = override
					? new Headers(override.split(',').map((name): [string, string] => [name, passed.headers.get(`x-middleware-request-${name}`)!]))
					: request.headers;
				const { pathname } = new URL(request.url);
				const handler = routes[pathname]?.[request.method];
				const response = handler
					? await handler(new Request(request, { headers }))
					: pathname === '/' // `app/page.js`, a server component: it has the headers only.
						? Response.json(await loadMe(headers))
						: new Response(null, { status: 404 });
				const out = new Response(response.body, response);
				for (const value of passed.headers.getSetCookie()) out.headers.append('set-cookie', value);
				return out;
			};
		}
	},
	{
		name: 'vite-hono',
		page: `${WEB}/`,
		origin: WEB,
		base: '/api',
		me: '/api/me',
		report: '/api/report',
		async load() {
			const { app } = await example<{ app: { fetch: App } }>('vite-hono/api/src/app.js');
			return (request) => app.fetch(request);
		}
	}
];

describe.each(examples)('example: $name', (example) => {
	let mock: Mock;
	let user: MockUser;
	let app: App;
	let jar: Jar;

	beforeEach(async () => {
		mock = await createMock();
		user = mock.addUser();
		jar = new Jar();
		vi.useFakeTimers({ now: mock.now(), toFake: ['Date'] });
		vi.stubGlobal('fetch', mock.fetch);
		vi.stubEnv('OXARIUM_AUTH_ISSUER', ISSUER);
		vi.stubEnv('OXARIUM_CLIENT_ID', CLIENT_ID);
		vi.stubEnv('OXARIUM_SECRET_KEY', SECRET_KEY);
		vi.resetModules();
		app = await example.load();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	/** A request as the browser would send it from the page, cookies included. */
	async function browser(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		if (jar.header) headers.set('cookie', jar.header);
		if (init.method === 'POST') headers.set('origin', new URL(example.page).origin);
		const response = await app(new Request(example.origin + path, { ...init, headers }));
		jar.take(response);
		return response;
	}
	const json = async (response: Response) => (await response.json()) as Record<string, unknown>;
	const report = (id: string) => browser(example.report, { method: 'POST', body: JSON.stringify({ id }) });

	async function signIn(): Promise<Response> {
		const started = await browser(`${example.base}/auth/login?return_to=${encodeURIComponent(example.page)}`);
		const back = mock.authorize(started.headers.get('location')!, user);
		return browser(new URL(back).pathname + new URL(back).search);
	}

	it('signs in, returns to the page, and says who is there', async () => {
		expect(await json(await browser(example.me))).toEqual({ user: null });
		const finished = await signIn();
		expect(finished.status).toBe(302);
		expect(finished.headers.get('location')).toBe(example.page);
		expect(jar.names()).toEqual(['__Host-oxa_session']);
		expect(await json(await browser(example.me))).toEqual({
			user: { email: 'rani@example.com', name: 'Rani Wijaya' },
			pro: false,
			credits: 0
		});
	});

	it('the paid feature: 401 signed out, 402 without the plan, then one credit per report', async () => {
		expect((await report('click-0001')).status).toBe(401);
		await signIn();
		expect(await json(await report('click-0001'))).toEqual({ code: 'upgrade_required' });

		// Paying: the checkout route creates the payment for this user and leaves for the pay page.
		const checkout = await browser(`${example.base}/billing/checkout?product=pro_monthly`, { headers: { accept: 'text/html' } });
		expect(checkout.status).toBe(303);
		expect(checkout.headers.get('location')).toMatch(new RegExp(`^${ISSUER}/pay/`));
		expect(JSON.parse(mock.calls.at(-1)!.body)).toMatchObject({ product: 'pro_monthly', user_id: user.id });

		// The payment went through (the platform grants the entitlement) and credits were added.
		mock.entitlements.set(user.id, [{ entitlement: 'pro', expires_at: null, source: 'subscription' }]);
		await mock.fetch(`${ISSUER}/v1/ledgers/ai_credits/credit`, {
			method: 'POST',
			headers: { authorization: `Bearer ${SECRET_KEY}`, 'idempotency-key': 'welcome-0001', 'content-type': 'application/json' },
			body: JSON.stringify({ user_id: user.id, amount: 2, reason: 'welcome' })
		});
		// hasAccess is cached for 30 seconds per user.
		mock.advance(31);
		vi.setSystemTime(mock.now());

		expect(await json(await browser(example.me))).toMatchObject({ pro: true, credits: 2 });
		const first = await report('click-0002');
		expect(first.status).toBe(200);
		expect(await json(first)).toEqual({ report: 'Report for rani@example.com', credits: 1 });
		// The same click again is not charged twice.
		expect(await json(await report('click-0002'))).toMatchObject({ credits: 1 });
		expect(await json(await report('click-0003'))).toMatchObject({ credits: 0 });
		expect(await json(await report('click-0004'))).toEqual({ code: 'no_credits' });
		expect((await browser(example.report, { method: 'POST', body: '{}' })).status).toBe(400);
		expect(mock.events.filter((event) => event.name === 'report_created')).toHaveLength(3);
	});

	it('keeps the session across the access token lifetime, and signs out', async () => {
		await signIn();
		const before = jar.get('__Host-oxa_session');
		mock.advance(601);
		vi.setSystemTime(mock.now());
		expect(await json(await browser(example.me))).toMatchObject({ user: { email: 'rani@example.com' } });
		// The rotated refresh token reached the browser.
		expect(jar.get('__Host-oxa_session')).not.toBe(before);
		expect(mock.state.tokenCalls).toBe(2);

		const out = await browser(`${example.base}/auth/logout`, { method: 'POST' });
		expect(out.status).toBe(303);
		expect(new URL(out.headers.get('location')!).searchParams.get('post_logout_redirect_uri')).toBe(example.page);
		expect(jar.names()).toEqual([]);
		expect(await json(await browser(example.me))).toEqual({ user: null });
	});

	it('refuses a sign-out posted from another site, and a return to one', async () => {
		await signIn();
		const forged = await app(
			new Request(`${example.origin}${example.base}/auth/logout`, { method: 'POST', headers: { cookie: jar.header, origin: 'https://evil.example' } })
		);
		expect(forged.status).toBe(403);
		const started = await browser(`${example.base}/auth/login?return_to=https://evil.example/`);
		const finished = await browser(new URL(mock.authorize(started.headers.get('location')!, user)).href.replace(example.origin, ''));
		expect(finished.headers.get('location')).toBe(example.page);
	});
});

describe('example: nextjs, the page', () => {
	it('is rendered with a session the proxy refreshed in the same request', async () => {
		const mock = await createMock();
		const user = mock.addUser();
		const jar = new Jar();
		vi.useFakeTimers({ now: mock.now(), toFake: ['Date'] });
		vi.stubGlobal('fetch', mock.fetch);
		vi.stubEnv('OXARIUM_AUTH_ISSUER', ISSUER);
		vi.stubEnv('OXARIUM_CLIENT_ID', CLIENT_ID);
		vi.stubEnv('OXARIUM_SECRET_KEY', SECRET_KEY);
		vi.resetModules();
		try {
			const app = await examples[0]!.load();
			const browser = async (path: string) => {
				const response = await app(new Request(NEXT + path, { headers: jar.header ? { cookie: jar.header } : {} }));
				jar.take(response);
				return response;
			};
			expect(await (await browser('/')).json()).toEqual({ user: null });
			const started = await browser('/auth/login');
			const back = new URL(mock.authorize(started.headers.get('location')!, user));
			await browser(back.pathname + back.search);
			const before = jar.header;

			// The access token ran out while the tab was idle; the next page load is one request.
			mock.advance(600);
			vi.setSystemTime(mock.now());
			const refreshes = () => mock.calls.filter((call) => call.path === '/token').length;
			const count = refreshes();
			const page = (await (await browser('/')).json()) as { user: { email: string } | null };
			expect(page.user?.email).toBe('rani@example.com');
			expect(refreshes()).toBe(count + 1);
			expect(jar.header).not.toBe(before);
			// And the browser now holds the session the page was rendered with.
			expect(((await (await browser('/')).json()) as typeof page).user?.email).toBe('rani@example.com');
			expect(refreshes()).toBe(count + 1);
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});
});
