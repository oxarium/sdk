// The analytics tag served as `/_oxarium/a.js` (≤ 1.5 KiB minified; `npm run size` enforces it).
// No cookie, no storage, no third-party request. One beacon per page view and per custom event.
(() => {
	const w = window;
	const d = document;
	const n = navigator;
	const l = location;
	// Automated browsers and pages rendered ahead of a visit are not visits.
	if (n.webdriver) return;
	let last: string | undefined;

	const send = (name: string): void => {
		const q = new URLSearchParams(l.search);
		let referrer = '';
		try {
			const host = new URL(d.referrer).host;
			if (host !== l.host) referrer = host;
		} catch {
			// No referrer.
		}
		const utm = (key: string) => (q.get('utm_' + key) || '').slice(0, 60) || undefined;
		n.sendBeacon(
			'/_oxarium/e',
			JSON.stringify({
				name,
				path: l.pathname.slice(0, 200),
				referrer: referrer || undefined,
				utm_source: utm('source'),
				utm_medium: utm('medium'),
				utm_campaign: utm('campaign')
			})
		);
	};

	const view = (): void => {
		// One view per path: a query-only change or a repeated pushState is the same page.
		if (last === l.pathname) return;
		last = l.pathname;
		send('pageview');
	};

	const start = (): void => {
		const push = history.pushState;
		history.pushState = function (...args) {
			push.apply(this, args);
			view();
		};
		addEventListener('popstate', view);
		view();
	};

	(w as unknown as { oxarium: unknown }).oxarium = {
		track: (name: string): void => {
			if (/^[a-z][a-z0-9_]{0,39}$/.test(name) && name !== 'pageview') send(name);
		}
	};

	if ((d as unknown as { prerendering?: boolean }).prerendering) {
		d.addEventListener('prerenderingchange', start, { once: true });
	} else {
		start();
	}
})();
