import { isOxariumError } from '@oxarium/sdk';
import { ox, route } from '../../../lib/oxarium.js';

// The paid feature: needs the `pro` entitlement and costs one credit.
export const POST = route(async (request) => {
  const user = await ox.auth.requireUser(request);
  if (!(await ox.billing.hasAccess(user, 'pro'))) {
    return Response.json({ code: 'upgrade_required' }, { status: 402 });
  }
  // The browser sends one id per click, so a retry of the same click is charged once.
  const { id } = await request.json().catch(() => ({}));
  if (typeof id !== 'string') return Response.json({ code: 'bad_request' }, { status: 400 });
  try {
    const entry = await ox.ledger.debit('ai_credits', user, 1, {
      reason: 'report',
      idempotencyKey: `report-${id}`,
    });
    await ox.analytics.track('report_created', { user });
    return Response.json({ report: `Report for ${user.email}`, credits: entry.balance_after });
  } catch (error) {
    if (isOxariumError(error, 'insufficient_balance')) {
      return Response.json({ code: 'no_credits' }, { status: 402 });
    }
    if (isOxariumError(error, 'validation_failed')) {
      return Response.json({ code: 'bad_request' }, { status: 400 });
    }
    throw error;
  }
});
