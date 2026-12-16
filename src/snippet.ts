// The analytics tag served as `/_oxarium/a.js` (≤ 3 KiB minified; `npm run size` enforces it).
// No cookie, no storage, no third-party request. One beacon per page view and per custom event,
// and for each page view one `engagement` and (once per load) one `vitals` beacon when it ends.
(() => {
	const w = window;
	const d = document;
	const n = navigator;
	const l = location;
	// Automated browsers and pages rendered ahead of a visit are not visits.
	if (n.webdriver) return;
	type Props = Record<string, string | number | boolean>;
	let last: string | undefined;
	// The access token of `oxarium.identify`, sent once per page view; never stored.
	let identity: string | undefined;
	let identified: string | undefined;
	// Visible time of the current page view.
	let shownAt = 0;
	let engaged = 0;
	// Web Vitals of this load, sent with the first page view's end.
	const vitals: Record<string, number> = {};
	let vitalsSent = false;

	const beacon = (body: Record<string, unknown>): void => {
		if (identity && identified !== last) {
			body.identity = identity;
			identified = last;
		}
		n.sendBeacon('/_oxarium/e', JSON.stringify(body));
	};

	const send = (name: string, props?: Props): void => {
		const q = new URLSearchParams(l.search);
		let referrer = '';
		try {
			const host = new URL(d.referrer).host;
			if (host !== l.host) referrer = host;
		} catch {
			// No referrer.
		}
		const utm = (key: string) => (q.get('utm_' + key) || '').slice(0, 60) || undefined;
		const view = name === 'pageview';
		beacon({
			name,
			path: l.pathname.slice(0, 200),
			referrer: referrer || undefined,
			utm_source: utm('source'),
			utm_medium: utm('medium'),
			utm_campaign: utm('campaign'),
			utm_term: utm('term'),
			utm_content: utm('content'),
			title: view ? d.title.slice(0, 200) || undefined : undefined,
			screen: view ? w.screen.width : undefined,
			language: view ? n.language : undefined,
			props
		});
	};

	const visible = (): boolean => d.visibilityState === 'visible';

	// The end of a page view: its engaged time, and this load's vitals once.
	const end = (): void => {
		if (last === undefined) return;
		if (shownAt) engaged += Date.now() - shownAt;
		shownAt = visible() ? Date.now() : 0;
		if (engaged > 0) beacon({ name: 'engagement', path: last, engaged_ms: Math.round(engaged) });
		engaged = 0;
		if (!vitalsSent && Object.keys(vitals).length) {
			vitalsSent = true;
			beacon({ name: 'vitals', path: last, ...vitals });
		}
	};

	const view = (): void => {
		// One view per path: a query-only change or a repeated pushState is the same page.
		if (last === l.pathname) return;
		end();
		last = l.pathname;
		shownAt = visible() ? Date.now() : 0;
		send('pageview');
	};

	type Entry = { startTime: number; duration: number; value: number; hadRecentInput: boolean; responseStart: number };
	const observe = (type: string, f: (e: Entry) => void): void => {
		try {
			new PerformanceObserver((list) => list.getEntries().forEach((e) => f(e as never))).observe({
				type,
				buffered: true,
				durationThreshold: 40
			} as PerformanceObserverInit);
		} catch {
			// Not supported here.
		}
	};

	const start = (): void => {
		const push = history.pushState;
		history.pushState = function (...args) {
			push.apply(this, args);
			view();
		};
		addEventListener('popstate', view);
		addEventListener('pagehide', end);
		d.addEventListener('visibilitychange', () => {
			if (visible()) shownAt = Date.now();
			else if (shownAt) {
				engaged += Date.now() - shownAt;
				shownAt = 0;
			}
		});
		const ms = (v: number) => Math.round(v);
		observe('largest-contentful-paint', (e) => (vitals.lcp_ms = ms(e.startTime)));
		observe('event', (e) => (vitals.inp_ms = Math.max(vitals.inp_ms || 0, ms(e.duration))));
		observe('layout-shift', (e) => {
			if (!e.hadRecentInput) vitals.cls = Math.round(((vitals.cls || 0) + e.value) * 1e4) / 1e4;
		});
		observe('navigation', (e) => (vitals.ttfb_ms = ms(e.responseStart)));
		view();
	};

	(w as unknown as { oxarium: unknown }).oxarium = {
		// Custom properties: up to 30 keys like event names; a string (≤ 200), number or boolean each.
		track: (name: string, props?: Props): void => {
			if (!/^[a-z][a-z0-9_]{0,39}$/.test(name) || ['pageview', 'engagement', 'vitals'].includes(name)) return;
			let kept: Props | undefined;
			for (const [k, v] of Object.entries(props || {}).slice(0, 30)) {
				if (/^[a-z][a-z0-9_]{0,39}$/.test(k) && (typeof v == 'number' ? isFinite(v) : ['string', 'boolean'].includes(typeof v))) {
					(kept ||= {})[k] = typeof v == 'string' ? v.slice(0, 200) : v;
				}
			}
			send(name, kept);
		},
		// The app's Oxarium auth access token: the control plane keeps only its user id.
		identify: (token?: string): void => {
			identity = token || undefined;
			identified = undefined;
		}
	};

	if ((d as unknown as { prerendering?: boolean }).prerendering) {
		d.addEventListener('prerenderingchange', start, { once: true });
	} else {
		start();
	}
})();
