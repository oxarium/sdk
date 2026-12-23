import { OxariumError } from './errors.js';

export interface OxariumOptions {
	/** `https://<workspace>.<auth domain>`. Default: `OXARIUM_AUTH_ISSUER`. */
	issuer?: string;
	/** The project's client id. Default: `OXARIUM_CLIENT_ID`. */
	clientId?: string;
	/** `production` or `preview`, for webhooks. Default: `OXARIUM_ENVIRONMENT_KIND`. */
	environment?: 'production' | 'preview';
	/** The environment's secret key (`oxs_…`). Default: `OXARIUM_SECRET_KEY`. Server only. */
	secretKey?: string;
	/** Public address of this app, e.g. `https://app.example.com`. Default: `OXARIUM_URL`, else the request's origin. */
	appUrl?: string;
	/** Where the variables are read from when not given. Default: `process.env`. On edge runtimes pass the bindings. */
	env?: Record<string, string | undefined>;
	/** Default `globalThis.fetch`. */
	fetch?: typeof fetch;
	/** Paths of the app's own auth routes. */
	routes?: Partial<Routes>;
	/**
	 * Origins of a front end served apart from this app (a static site calling an API). Sign-in
	 * may return to them, sign-out may be posted from them, and the first is where sign-out ends.
	 */
	webOrigins?: string[];
	/** Scopes asked for at sign-in. `openid` is always included. */
	scopes?: string[];
	/** For tests: the current time in milliseconds. */
	now?: () => number;
}

export interface Routes {
	login: string;
	callback: string;
	logout: string;
	checkout: string;
	/** Where a signed-in user lands when no `return_to` was given, and after sign-out. */
	home: string;
}

export interface Config {
	issuer: string;
	clientId: string;
	secretKey: string | undefined;
	appUrl: string | undefined;
	fetch: typeof fetch;
	routes: Routes;
	webOrigins: string[];
	scopes: string[];
	now: () => number;
}

function processEnv(): Record<string, string | undefined> {
	const scope = globalThis as { process?: { env?: Record<string, string | undefined> } };
	return scope.process?.env ?? {};
}

/** `https://host` with no path, query or trailing slash; http only for localhost. */
function origin(value: string, name: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new OxariumError('configuration', `${name} is not a URL: ${value}`);
	}
	const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
		throw new OxariumError('configuration', `${name} must use https`);
	}
	if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
		throw new OxariumError('configuration', `${name} must be an origin without a path: ${value}`);
	}
	return url.origin;
}

export function resolveConfig(options: OxariumOptions = {}): Config {
	const env = options.env ?? processEnv();
	const issuer = options.issuer ?? env.OXARIUM_AUTH_ISSUER;
	const clientId = options.clientId ?? env.OXARIUM_CLIENT_ID;
	if (!issuer) throw new OxariumError('configuration', 'OXARIUM_AUTH_ISSUER is not set');
	if (!clientId) throw new OxariumError('configuration', 'OXARIUM_CLIENT_ID is not set');
	const appUrl = options.appUrl ?? env.OXARIUM_URL;
	const fetcher = options.fetch ?? globalThis.fetch;
	const webOrigins = (options.webOrigins ?? []).map((value) => origin(value, 'webOrigins'));
	return {
		issuer: origin(issuer, 'issuer'),
		clientId,
		secretKey: options.secretKey ?? env.OXARIUM_SECRET_KEY,
		appUrl: appUrl ? origin(appUrl, 'appUrl') : undefined,
		// Unbound `fetch` throws "Illegal invocation" on some runtimes.
		fetch: (input, init) => fetcher(input, init),
		routes: {
			login: '/auth/login',
			callback: '/auth/callback',
			logout: '/auth/logout',
			checkout: '/billing/checkout',
			home: webOrigins[0] ? `${webOrigins[0]}/` : '/',
			...options.routes
		},
		webOrigins,
		scopes: [...new Set(['openid', ...(options.scopes ?? ['email', 'profile', 'offline_access', 'attributes'])])],
		now: options.now ?? Date.now
	};
}

export function requireSecretKey(config: Config): string {
	if (!config.secretKey) throw new OxariumError('configuration', 'OXARIUM_SECRET_KEY is not set');
	return config.secretKey;
}
