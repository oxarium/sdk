/**
 * Browser helpers. They link to the app's own routes (the server half of the SDK) and never
 * hold a token or a key: the session lives in an HttpOnly cookie.
 */

export interface ClientRoutes {
	login?: string;
	logout?: string;
	checkout?: string;
}

/** Sends the browser to sign in, and back to `returnTo` (default: the current page). */
export function login(options: { returnTo?: string; routes?: ClientRoutes } = {}): void {
	const returnTo = options.returnTo ?? location.pathname + location.search;
	location.assign(`${options.routes?.login ?? '/auth/login'}?return_to=${encodeURIComponent(returnTo)}`);
}

/** Signs out: a form post to the app's logout route (a link could be triggered by any site). */
export function logout(options: { routes?: ClientRoutes } = {}): void {
	const form = document.createElement('form');
	form.method = 'post';
	form.action = options.routes?.logout ?? '/auth/logout';
	form.hidden = true;
	document.body.append(form);
	form.submit();
}

/** Opens the checkout of a product for the signed-in user. */
export function checkout(product: string, options: { routes?: ClientRoutes } = {}): void {
	location.assign(`${options.routes?.checkout ?? '/billing/checkout'}?product=${encodeURIComponent(product)}`);
}

/**
 * Counts a custom event (`^[a-z][a-z0-9_]{0,39}$`). Uses the analytics tag when the page has
 * it (`<script defer src="/_oxarium/a.js">`), and sends the same beacon when it has not
 * loaded yet. No cookie, no storage.
 */
export function track(name: string): void {
	const tag = (globalThis as { oxarium?: { track?: (name: string) => void } }).oxarium;
	if (tag?.track) return tag.track(name);
	if (!/^[a-z][a-z0-9_]{0,39}$/.test(name) || navigator.webdriver) return;
	navigator.sendBeacon?.('/_oxarium/e', JSON.stringify({ name, path: location.pathname.slice(0, 200) }));
}
