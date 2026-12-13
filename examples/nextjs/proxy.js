import { ox } from './lib/oxarium.js';

// Runs in front of every page and route (Next.js 16; name the file and the export `middleware`
// on Next.js 15). It refreshes the session when it is about to expire, sets the new cookie on
// the browser and hands it to the page of the same request, so server components only read.
// To keep signed-out visitors away from a section: ox.auth.middleware({ protect: ['/dashboard'] }).
export const proxy = ox.auth.middleware();

export const config = { matcher: ['/((?!_next/|_oxarium/|favicon.ico).*)'] };
