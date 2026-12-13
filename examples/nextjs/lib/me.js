import { ox } from './oxarium.js';

/**
 * Who is signed in, what they paid for and how many credits they have. Takes a request (route
 * handlers) or the request headers alone (server components: `await headers()`).
 */
export async function loadMe(input) {
  const user = await ox.auth.getUser(input);
  if (!user) return { user: null };
  const [pro, balances] = await Promise.all([ox.billing.hasAccess(user, 'pro'), user.balances]);
  return {
    user: { email: user.email, name: user.name },
    pro,
    credits: balances.ai_credits ?? 0,
  };
}
