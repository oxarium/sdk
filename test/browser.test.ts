import { transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';

interface Beacon {
	url: string;
	body: Record<string, unknown>;
}

/** Runs the analytics tag in a stand-in for a page and collects what it sends. */
async function page(options: { url: string; referrer?: string; webdriver?: boolean; prerendering?: boolean; hidden?: boolean }) {
	const source = (await transform(readFileSync('src/snippet.ts', 'utf8'), { loader: 'ts', minify: true })).code;
	const beacons: Beacon[] = [];
	const listeners = new Map<string, () => void>();
	const location = new URL(options.url);
	const storage = vi.fn();
	const document = {
		referrer: options.referrer ?? '',
		title: 'Pricing — Shop',
		visibilityState: options.hidden ? 'hidden' : 'visible',
		prerendering: options.prerendering ?? false,
		addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
		set cookie(_: string) {
			storage();
		}
	};
	const history = {
		pushState(_: unknown, __: string, to: string) {
			location.href = new URL(to, location.href).href;
		}
	};
	const window: Record<string, unknown> = { screen: { width: 390 } };
	const navigator = {
		webdriver: options.webdriver ?? false,
		language: 'id-ID',
		sendBeacon: (url: string, body: string) => beacons.push({ url, body: JSON.parse(body) as Record<string, unknown> })
	};
	const addEventListener = (name: string, listener: () => void) => listeners.set(name, listener);
	const trap = new Proxy({}, { get: storage, set: storage });
	new Function('window', 'document', 'navigator', 'location', 'history', 'addEventListener', 'localStorage', 'sessionStorage', source)(
		window, document, navigator, location, history, addEventListener, trap, trap
	);
	const oxarium = window.oxarium as { track(name: string, props?: Record<string, unknown>): void; identify(token?: string): void } | undefined;
	return { beacons, history, listeners, location, document, storage, oxarium };
}

describe('analytics tag', () => {
	it('sends one page view: path only, referrer host, campaign tags', async () => {
		const { beacons } = await page({
			url: 'https://app.example.test/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=launch&token=secret#plans',
			referrer: 'https://www.google.com/search?q=private+query'
		});
		expect(beacons).toEqual([
			{
				url: '/_oxarium/e',
				body: {
					name: 'pageview',
					path: '/pricing',
					referrer: 'www.google.com',
					utm_source: 'newsletter',
					utm_medium: 'email',
					utm_campaign: 'launch',
					title: 'Pricing — Shop',
					screen: 390,
					language: 'id-ID'
				}
			}
		]);
		expect(JSON.stringify(beacons)).not.toMatch(/secret|private|plans/);
	});

	it('same-site referrers are dropped; long values are cut', async () => {
		const { beacons } = await page({
			url: `https://app.example.test/${'a'.repeat(300)}?utm_source=${'s'.repeat(100)}`,
			referrer: 'https://app.example.test/home'
		});
		expect(beacons[0]!.body.referrer).toBeUndefined();
		expect((beacons[0]!.body.path as string).length).toBe(200);
		expect((beacons[0]!.body.utm_source as string).length).toBe(60);
	});

	it('counts single-page navigation once per path', async () => {
		const { beacons, history, listeners, location } = await page({ url: 'https://app.example.test/' });
		history.pushState(null, '', '/projects');
		history.pushState(null, '', '/projects?tab=2');
		location.href = 'https://app.example.test/';
		listeners.get('popstate')!();
		const views = beacons.filter((b) => b.body.name === 'pageview');
		expect(views.map((b) => b.body.path)).toEqual(['/', '/projects', '/']);
	});

	it('track() sends custom events with valid names only', async () => {
		const { beacons, oxarium } = await page({ url: 'https://app.example.test/' });
		oxarium!.track('signup_clicked');
		oxarium!.track('Signup Clicked');
		oxarium!.track('pageview');
		oxarium!.track('x'.repeat(41));
		expect(beacons.map((b) => b.body.name)).toEqual(['pageview', 'signup_clicked']);
	});

	it('track() keeps valid properties only', async () => {
		const { beacons, oxarium } = await page({ url: 'https://app.example.test/' });
		oxarium!.track('purchase_clicked', { plan: 'pro', seats: 3, yearly: true, 'Bad Key': 1, nested: { a: 1 }, nan: NaN, long: 'x'.repeat(300) });
		oxarium!.track('engagement');
		expect(beacons.map((b) => b.body.name)).toEqual(['pageview', 'purchase_clicked']);
		expect(beacons[1]!.body.props).toEqual({ plan: 'pro', seats: 3, yearly: true, long: 'x'.repeat(200) });
		expect(beacons[1]!.body.title).toBeUndefined();
	});

	it('identify() sends the token once per page view, never stored', async () => {
		const { beacons, history, oxarium, storage } = await page({ url: 'https://app.example.test/' });
		oxarium!.identify('eyJh.eyJz.c2ln');
		oxarium!.track('signup');
		oxarium!.track('onboarding_done');
		history.pushState(null, '', '/app');
		const sent = beacons.filter((b) => b.body.name !== 'engagement');
		expect(sent.map((b) => [b.body.name, b.body.identity])).toEqual([
			['pageview', undefined],
			['signup', 'eyJh.eyJz.c2ln'],
			['onboarding_done', undefined],
			['pageview', 'eyJh.eyJz.c2ln']
		]);
		oxarium!.identify();
		oxarium!.track('signed_out');
		expect(beacons.at(-1)!.body.identity).toBeUndefined();
		expect(storage).not.toHaveBeenCalled();
	});

	it('sends engaged time per page view and this load\'s vitals once, when the page ends', async () => {
		vi.useFakeTimers();
		const observers = new Map<string, (list: { getEntries(): unknown[] }) => void>();
		vi.stubGlobal(
			'PerformanceObserver',
			class {
				constructor(private f: (list: { getEntries(): unknown[] }) => void) {}
				observe(o: { type: string }) {
					observers.set(o.type, this.f);
				}
			}
		);
		try {
			const { beacons, document, history, listeners } = await page({ url: 'https://app.example.test/' });
			const emit = (type: string, ...entries: unknown[]) => observers.get(type)!({ getEntries: () => entries });
			emit('largest-contentful-paint', { startTime: 900.4 }, { startTime: 1800.6 });
			emit('layout-shift', { value: 0.05, hadRecentInput: false }, { value: 0.5, hadRecentInput: true }, { value: 0.02 });
			emit('event', { duration: 120 }, { duration: 64 });
			emit('navigation', { responseStart: 210.2 });
			vi.advanceTimersByTime(3000);
			// Hidden for a while: not engaged.
			document.visibilityState = 'hidden';
			listeners.get('visibilitychange')!();
			vi.advanceTimersByTime(60_000);
			document.visibilityState = 'visible';
			listeners.get('visibilitychange')!();
			vi.advanceTimersByTime(1000);
			history.pushState(null, '', '/next');
			vi.advanceTimersByTime(2000);
			listeners.get('pagehide')!();
			const ends = beacons.filter((b) => b.body.name !== 'pageview').map((b) => b.body);
			expect(ends).toEqual([
				{ name: 'engagement', path: '/', engaged_ms: 4000 },
				{ name: 'vitals', path: '/', lcp_ms: 1801, cls: 0.07, inp_ms: 120, ttfb_ms: 210 },
				{ name: 'engagement', path: '/next', engaged_ms: 2000 }
			]);
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it('sends nothing from automated browsers, and waits while prerendering', async () => {
		const automated = await page({ url: 'https://app.example.test/', webdriver: true });
		expect(automated.beacons).toEqual([]);
		const prerendered = await page({ url: 'https://app.example.test/', prerendering: true });
		expect(prerendered.beacons).toEqual([]);
		prerendered.listeners.get('prerenderingchange')!();
		expect(prerendered.beacons).toHaveLength(1);
	});

	it('sets no cookie and touches no storage', async () => {
		const { storage, history, oxarium } = await page({ url: 'https://app.example.test/' });
		history.pushState(null, '', '/x');
		oxarium!.track('signup_clicked');
		expect(storage).not.toHaveBeenCalled();
	});
});

describe('@oxarium/sdk/client', () => {
	afterEach(() => vi.unstubAllGlobals());

	function browser(url: string) {
		const assigned: string[] = [];
		const beacons: string[] = [];
		const location = Object.assign(new URL(url), { assign: (to: string) => assigned.push(to) });
		vi.stubGlobal('location', location);
		vi.stubGlobal('navigator', { webdriver: false, sendBeacon: (_: string, body: string) => beacons.push(body) });
		return { assigned, beacons };
	}

	it('login and checkout link to the app\'s own routes, with encoded values', () => {
		const { assigned } = browser('https://app.example.test/docs?page=2');
		client.login();
		client.login({ returnTo: '/a&b=c' });
		client.checkout('pro monthly&x=1');
		expect(assigned).toEqual([
			'/auth/login?return_to=%2Fdocs%3Fpage%3D2',
			'/auth/login?return_to=%2Fa%26b%3Dc',
			'/billing/checkout?product=pro%20monthly%26x%3D1'
		]);
	});

	it('logout posts a form to the logout route', () => {
		browser('https://app.example.test/');
		const form = { method: '', action: '', hidden: false, submit: vi.fn() };
		const append = vi.fn();
		vi.stubGlobal('document', { createElement: () => form, body: { append } });
		client.logout();
		expect(form).toMatchObject({ method: 'post', action: '/auth/logout', hidden: true });
		expect(append).toHaveBeenCalledWith(form);
		expect(form.submit).toHaveBeenCalledOnce();
	});

	it('track uses the tag when present, else sends the same beacon', () => {
		const { beacons } = browser('https://app.example.test/pricing');
		client.track('signup_clicked');
		client.track('not valid');
		expect(beacons.map((b) => JSON.parse(b) as unknown)).toEqual([{ name: 'signup_clicked', path: '/pricing' }]);
		const tag = { track: vi.fn() };
		vi.stubGlobal('oxarium', tag);
		client.track('signup_clicked');
		expect(tag.track).toHaveBeenCalledWith('signup_clicked');
		expect(beacons).toHaveLength(1);
	});

	it('exports nothing that could hold a token', () => {
		expect(Object.keys(client).sort()).toEqual(['checkout', 'login', 'logout', 'track']);
		const source = readFileSync('src/client.ts', 'utf8');
		expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|access_token|secret/i);
	});
});
