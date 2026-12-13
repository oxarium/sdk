import { loadMe } from '../../../lib/me.js';
import { route } from '../../../lib/oxarium.js';

// The same answer the page starts with; the client asks again after it changed something.
export const GET = route(async (request) => Response.json(await loadMe(request)));
