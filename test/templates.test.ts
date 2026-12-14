import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_ID, createMock, ISSUER, Jar, type Mock, type MockUser, SECRET_KEY } from './mock.js';

// The CLI's starter templates (`oxa init`, ../cli/templates), run as they are against the
// in-process sign-in host: sign-in off, then sign-in, checkout and a paid route. The Vite + Hono
// API imports the SDK bundle it ships (vendor/), so that bundle is tested too. Skipped when the
// CLI repository is not checked out next to this one.
type App = (request: Request) => Response | Promise<Response>;

const TEMPLATES = new URL('../../cli/templates/', import.meta.url);
const present = existsSync(TEMPLATES);
const template = <T>(path: string): Promise<T> => import(/* @vite-ignore */ new URL(path, TEMPLATES).href) as Promise<T>;

const NEXT = 'https://next.example.test';
const WEB = 'https://app.example.test';

interface Template {
	name: string;
	origin: string;
	/** Where the app mounts its routes: the Hono API answers under `/api` of the page's hostname. */
	base: string;
	health: string;
	me: string;
	pro: string;
	load(): Promise<App>;
}

const templates: Template[] = [
	{
		name: 'nextjs',
		origin: NEXT,
		base: '',
		health: '/api/health',
		me: '/api/me',
		pro: '/api/pro',
		async load() {
			// What the Next.js router does with `app/**/route.js`.
			const routes: Record<string, Record<string, App>> = {
				'/auth/login': await template('nextjs/app/auth/login/route.js'),
				'/auth/callback': await template('nextjs/app/auth/callback/route.js'),
				'/auth/logout': await template('nextjs/app/auth/logout/route.js'),
				'/billing/checkout': await template('nextjs/app/billing/checkout/route.js'),
				'/api/me': await template('nextjs/app/api/me/route.js'),
				'/api/pro': await template('nextjs/app/api/pro/route.js'),
				'/api/health': await template('nextjs/app/api/health/route.js')
			};
			const { proxy } = await template<{ proxy: (request: Request) => Response | undefined | Promise<Response | undefined> }>(
				'nextjs/proxy.js'
			);
			const { loadMe } = await template<{ loadMe: (headers: Headers) => Promise<unknown> }>('nextjs/lib/oxarium.js');
			// What Next.js does with `proxy.js`: nothing returned, or "next", lets the request through
			// with the headers the proxy forwarded; its cookies are added to the answer.
			return async (request) => {
				const passed = (await proxy(request)) ?? new Response(null, { headers: { 'x-middleware-next': '1' } });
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
		origin: WEB,
		base: '/api',
		health: '/healthz',
		me: '/api/me',
		pro: '/api/pro',
		async load() {
			const { app } = await template<{ app: { fetch: App } }>('vite-hono/api/src/app.js');
			return (request) => app.fetch(request);
		}
	}
];

describe.skipIf(!present).each(templates)('template: $name', (t) => {
	let mock: Mock;
	let user: MockUser;
	let app: App;
	let jar: Jar;
	const page = `${t.origin}/`;

	async function start(signIn: boolean) {
		mock = await createMock();
		user = mock.addUser();
		jar = new Jar();
		vi.useFakeTimers({ now: mock.now(), toFake: ['Date'] });
		vi.stubGlobal('fetch', mock.fetch);
		if (signIn) {
			vi.stubEnv('OXARIUM_AUTH_ISSUER', ISSUER);
			vi.stubEnv('OXARIUM_CLIENT_ID', CLIENT_ID);
			vi.stubEnv('OXARIUM_SECRET_KEY', SECRET_KEY);
		} else {
			vi.stubEnv('OXARIUM_AUTH_ISSUER', '');
			vi.stubEnv('OXARIUM_CLIENT_ID', '');
		}
		vi.resetModules();
		app = await t.load();
	}
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	async function browser(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		if (jar.header) headers.set('cookie', jar.header);
		if (init.method === 'POST') headers.set('origin', t.origin);
		const response = await app(new Request(t.origin + path, { ...init, headers }));
		jar.take(response);
		return response;
	}
	const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

	it('runs without sign-in: the page says so, the health check answers, nothing throws', async () => {
		await start(false);
		expect((await browser(t.health)).status).toBe(200);
		if (t.name === 'vite-hono') expect(await json(await browser('/api/hello'))).toMatchObject({ message: 'Hello from the Hono API' });
		expect(await json(await browser(t.me))).toEqual({ signIn: false, user: null });
		const login = await browser(`${t.base}/auth/login`);
		expect(login.status).toBe(503);
		expect(await json(login)).toEqual({ code: 'sign_in_off' });
		expect((await browser(`${t.base}/billing/checkout?product=pro_monthly`)).status).toBe(503);
	});

	describe('with sign-in', () => {
		beforeEach(() => start(true));
		const me = () => browser(t.me);
		const pro = () => browser(t.pro);

		async function signIn(): Promise<Response> {
			const started = await browser(`${t.base}/auth/login?return_to=${encodeURIComponent(page)}`);
			const back = mock.authorize(started.headers.get('location')!, user);
			return browser(new URL(back).pathname + new URL(back).search);
		}

		it('signs in, pays through checkout, then the paid route answers', async () => {
			expect(await json(await me())).toEqual({ signIn: true, user: null });
			expect((await pro()).status).toBe(401);

			const finished = await signIn();
			expect(finished.status).toBe(302);
			expect(finished.headers.get('location')).toBe(page);
			expect(await json(await me())).toEqual({
				signIn: true,
				user: { email: 'rani@example.com', name: 'Rani Wijaya' },
				pro: false
			});
			expect(await json(await pro())).toEqual({ code: 'upgrade_required' });

			// The Upgrade button: the checkout route creates the payment for this user and leaves for the pay page.
			const checkout = await browser(`${t.base}/billing/checkout?product=pro_monthly`, { headers: { accept: 'text/html' } });
			expect(checkout.status).toBe(303);
			expect(checkout.headers.get('location')).toMatch(new RegExp(`^${ISSUER}/pay/`));
			expect(JSON.parse(mock.calls.at(-1)!.body)).toMatchObject({ product: 'pro_monthly', user_id: user.id });

			// The payment went through: the platform grants the entitlement. The page the user comes
			// back to says Pro at once: starting the checkout made hasAccess forget its old answer.
			mock.entitlements.set(user.id, [{ entitlement: 'pro', expires_at: null, source: 'payment' }]);
			expect(await json(await me())).toMatchObject({ pro: true });
			expect(await json(await pro())).toEqual({ message: 'Pro feature for rani@example.com' });
		});

		it('signs out, and refuses a sign-out posted from another site', async () => {
			await signIn();
			const forged = await app(
				new Request(`${t.origin}${t.base}/auth/logout`, { method: 'POST', headers: { cookie: jar.header, origin: 'https://evil.example' } })
			);
			expect(forged.status).toBe(403);
			const out = await browser(`${t.base}/auth/logout`, { method: 'POST' });
			expect(out.status).toBe(303);
			expect(jar.names()).toEqual([]);
			expect(await json(await me())).toEqual({ signIn: true, user: null });
		});
	});
});
