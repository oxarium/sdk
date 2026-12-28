import { OxariumError } from './errors.js';

export interface OxariumOptions {
	/**
	 * Address of the project's API, `https://<project>.<app domain>`; a preview's ends in
	 * `/preview/<name>`. Default: `OXARIUM_API_URL`.
	 */
	apiUrl?: string;
	/** The sign-in pages, `https://<workspace>.<auth domain>`. Default: `OXARIUM_SIGN_IN_URL`. */
	signInUrl?: string;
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

/** What a call to the server API needs. */
export interface Caller {
	/** Without a slash at the end. It may have a path, so paths are appended to it, never resolved against it. */
	apiUrl: string;
	secretKey: string | undefined;
	fetch: typeof fetch;
}

export interface Config extends Caller {
	signInUrl: string;
	/** Who issues this environment's tokens. */
	issuer: string;
	clientId: string;
	appUrl: string | undefined;
	routes: Routes;
	webOrigins: string[];
	scopes: string[];
	now: () => number;
}

function processEnv(): Record<string, string | undefined> {
	const scope = globalThis as { process?: { env?: Record<string, string | undefined> } };
	return scope.process?.env ?? {};
}

/** `http` on this very machine: a developer's. */
export const isLoopback = (url: URL): boolean =>
	url.protocol === 'http:' && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);

/** `https://host[/path]` with no query or trailing slash; http only for loopback. */
function address(value: string, name: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new OxariumError('configuration', `${name} is not a URL: ${value}`);
	}
	if (url.protocol !== 'https:' && !isLoopback(url)) {
		throw new OxariumError('configuration', `${name} must use https`);
	}
	if (url.search || url.hash || url.username || url.password) {
		throw new OxariumError('configuration', `${name} must be an address without a query or a login`);
	}
	return url.origin + url.pathname.replace(/\/+$/, '');
}

/** The same with no path either. */
function origin(value: string, name: string): string {
	const found = address(value, name);
	if (found !== new URL(found).origin) {
		throw new OxariumError('configuration', `${name} must be an origin without a path: ${value}`);
	}
	return found;
}

/** Neither is there on an older server, or in an app that has not been deployed since. */
function recent(name: 'OXARIUM_API_URL' | 'OXARIUM_SIGN_IN_URL', value: string | undefined, while_: string): string {
	if (value) return value;
	throw new OxariumError(
		'configuration',
		`${name} is not set. The server sets it from 0.1.0-rc.4 on, while ${while_} on; an app gets it when it is deployed again`
	);
}

/** The API's address and the key: all that an app needs that signs nobody in. */
export function resolveCaller(options: Pick<OxariumOptions, 'apiUrl' | 'secretKey' | 'env' | 'fetch'>, while_: string): Caller {
	const env = options.env ?? processEnv();
	const fetcher = options.fetch ?? globalThis.fetch;
	return {
		apiUrl: address(recent('OXARIUM_API_URL', options.apiUrl ?? env.OXARIUM_API_URL, while_), 'apiUrl'),
		secretKey: options.secretKey ?? env.OXARIUM_SECRET_KEY,
		// Unbound `fetch` throws "Illegal invocation" on some runtimes.
		fetch: (input, init) => fetcher(input, init)
	};
}

export function resolveConfig(options: OxariumOptions = {}): Config {
	const env = options.env ?? processEnv();
	const caller = resolveCaller(options, 'sign-in is');
	const signInUrl = origin(recent('OXARIUM_SIGN_IN_URL', options.signInUrl ?? env.OXARIUM_SIGN_IN_URL, 'sign-in is'), 'signInUrl');
	const clientId = options.clientId ?? env.OXARIUM_CLIENT_ID;
	if (!clientId) throw new OxariumError('configuration', 'OXARIUM_CLIENT_ID is not set');
	const appUrl = options.appUrl ?? env.OXARIUM_URL;
	const webOrigins = (options.webOrigins ?? []).map((value) => origin(value, 'webOrigins'));
	return {
		...caller,
		signInUrl,
		issuer: `${caller.apiUrl}/auth/v1`,
		clientId,
		appUrl: appUrl ? origin(appUrl, 'appUrl') : undefined,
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

export function requireSecretKey(config: Pick<Config, 'secretKey'>): string {
	if (!config.secretKey) throw new OxariumError('configuration', 'OXARIUM_SECRET_KEY is not set');
	return config.secretKey;
}
