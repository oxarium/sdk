import { ox, route } from '../../../lib/oxarium.js';

// Who is signed in, what they paid for and how many credits they have.
export const GET = route(async (request) => {
  const user = await ox.auth.getUser(request);
  if (!user) return Response.json({ user: null });
  const [pro, balances] = await Promise.all([ox.billing.hasAccess(user, 'pro'), user.balances]);
  return Response.json({
    user: { email: user.email, name: user.name },
    pro,
    credits: balances.ai_credits ?? 0,
  });
});
