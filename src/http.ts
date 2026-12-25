import { type Config, requireSecretKey } from './config.js';
import { type FieldError, OxariumError } from './errors.js';

export interface ApiRequest {
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	headers?: Record<string, string>;
	/** Sent instead of the secret key (a user's access token, for `/v1/me`). */
	bearer?: string;
}

/** Turns any non-2xx answer into an `OxariumError` carrying the problem code. */
export async function fail(response: Response): Promise<never> {
	let problem: Record<string, unknown> = {};
	try {
		const body: unknown = await response.json();
		if (body && typeof body === 'object') problem = body as Record<string, unknown>;
	} catch {
		// Not JSON: the status has to do.
	}
	// OAuth endpoints answer `{ error, error_description }`, the API a problem document.
	const code =
		typeof problem.code === 'string'
			? problem.code
			: typeof problem.error === 'string'
				? problem.error
				: response.status === 401
					? 'unauthenticated'
					: response.status === 429
						? 'rate_limited'
						: `http_${response.status}`;
	const message =
		[problem.detail, problem.title, problem.error_description].find((v) => typeof v === 'string') ??
		`request failed with ${response.status}`;
	const retryAfter = Number(response.headers.get('retry-after'));
	throw new OxariumError(code, message as string, {
		status: response.status,
		errors: Array.isArray(problem.errors) ? (problem.errors as FieldError[]) : [],
		requestId:
			typeof problem.request_id === 'string'
				? problem.request_id
				: (response.headers.get('x-request-id') ?? undefined),
		retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
		problem
	});
}

export async function send(config: Config, input: string, init: RequestInit): Promise<Response> {
	try {
		// Redirects are never followed: a key or a token must not travel to another host.
		return await config.fetch(input, { ...init, redirect: 'manual' });
	} catch (cause) {
		throw new OxariumError('network', `could not reach ${new URL(input).host}`, { cause });
	}
}

/** One call to the server API at this environment's address, authenticated with the secret key. */
export async function api<T>(
	config: Config,
	method: string,
	path: string,
	request: ApiRequest = {}
): Promise<T> {
	// `fetch` resolves these two however they are written: an id of `..` would call another path.
	if (/\/\.\.?(\/|$)/.test(path)) throw new OxariumError('not_found', 'no such id', { status: 404 });
	const url = new URL(config.apiUrl + path);
	for (const [name, value] of Object.entries(request.query ?? {})) {
		if (value !== undefined) url.searchParams.set(name, String(value));
	}
	const headers: Record<string, string> = {
		accept: 'application/json',
		authorization: `Bearer ${request.bearer ?? requireSecretKey(config)}`,
		...request.headers
	};
	if (request.body !== undefined) headers['content-type'] = 'application/json';
	const response = await send(config, url.href, {
		method,
		headers,
		body: request.body === undefined ? undefined : JSON.stringify(request.body)
	});
	if (!response.ok) return fail(response);
	if (response.status === 204 || response.status === 202) return undefined as T;
	return (await response.json()) as T;
}

/** A path segment from a caller's value: never lets it add segments or a query. */
export const segment = (value: string): string => encodeURIComponent(value);

export interface Page<T> {
	data: T[];
	next_cursor: string | null;
}
