import { isOxariumError, oxarium } from '@oxarium/sdk';

// Reads OXARIUM_API_URL, OXARIUM_SIGN_IN_URL, OXARIUM_CLIENT_ID and OXARIUM_SECRET_KEY, which the platform sets.
export const ox = oxarium();

/** Runs a route handler; a signed-out caller gets the SDK's own answer (401, or the way to sign in). */
export const route = (handler) => async (request) => {
  try {
    return ox.auth.respond(request, await handler(request));
  } catch (error) {
    if (isOxariumError(error) && error.response) return error.response;
    throw error;
  }
};
