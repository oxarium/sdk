import { type Caller, type Config, requireSecretKey } from './config.js';
import { type FieldError, OxariumError } from './errors.js';

export interface ApiRequest {
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	/** Sent as it is, in place of a JSON body. */
	bytes?: Uint8Array<ArrayBuffer>;
	headers?: Record<string, string>;
	signal?: AbortSignal;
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

export async function send(config: Pick<Config, 'fetch'>, input: string, init: RequestInit): Promise<Response> {
	try {
		// Redirects are never followed: a key or a token must not travel to another host.
		return await config.fetch(input, { ...init, redirect: 'manual' });
	} catch (cause) {
		// Whoever hangs up knows why, and expects their own reason back.
		if (init.signal?.aborted) throw cause;
		throw new OxariumError('network', `could not reach ${new URL(input).host}`, { cause });
	}
}

/** One call to the server API at this environment's address, authenticated with the secret key. */
export async function call(caller: Caller, method: string, path: string, request: ApiRequest = {}): Promise<Response> {
	// These two are no names in a URL: `fetch` resolves them, however they are written.
	if (/\/\.\.?(\/|$)/.test(path)) throw new OxariumError('not_found', 'no such id', { status: 404 });
	const url = new URL(caller.apiUrl + path);
	for (const [name, value] of Object.entries(request.query ?? {})) {
		if (value !== undefined) url.searchParams.set(name, String(value));
	}
	const headers: Record<string, string> = {
		accept: 'application/json',
		authorization: `Bearer ${request.bearer ?? requireSecretKey(caller)}`,
		...request.headers
	};
	if (request.bytes) headers['content-type'] = 'application/octet-stream';
	else if (request.body !== undefined) headers['content-type'] = 'application/json';
	const response = await send(caller, url.href, {
		method,
		headers,
		body: request.bytes ?? (request.body === undefined ? undefined : JSON.stringify(request.body)),
		signal: request.signal
	});
	return response.ok ? response : fail(response);
}

/** The same with an answer in JSON, or with none. */
export async function api<T>(caller: Caller, method: string, path: string, request: ApiRequest = {}): Promise<T> {
	const response = await call(caller, method, path, request);
	if (response.status === 204 || response.status === 202) return undefined as T;
	try {
		return (await response.json()) as T;
	} catch (cause) {
		if (request.signal?.aborted) throw cause;
		throw new OxariumError('network', `the answer of ${new URL(caller.apiUrl).host} broke off`, { cause });
	}
}

/** A path segment from a caller's value: never lets it add segments or a query. */
export const segment = (value: string): string => encodeURIComponent(value);

export type { Caller } from './config.js';

export interface Page<T> {
	data: T[];
	next_cursor: string | null;
}
