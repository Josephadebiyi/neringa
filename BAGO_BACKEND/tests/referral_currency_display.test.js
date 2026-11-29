import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/postgres/db.js', () => ({
  query: vi.fn(async (sql) => {
    if (sql.includes('SELECT country')) return { rows: [{ country: 'Nigeria' }] };
    if (sql.includes('preferred_currency')) return { rows: [{ preferred_currency: 'EUR' }] };
    if (sql.includes('FROM public.referral_milestone_rewards')) return { rows: [
      { referred_id: 'r1', amount: 2000, currency: 'NGN', status: 'available' },
      { referred_id: 'r1', amount: 3, currency: 'USD', status: 'pending' },
    ] };
    if (sql.includes('WHERE p.referred_by')) return { rows: [
      { id: 'r1', first_name: 'Private', referral_name_consent: false, kyc_status: 'approved', completed_shipments: 1 },
    ] };
    throw new Error(`Unexpected query: ${sql}`);
  }),
  queryOne: vi.fn(), withTransaction: vi.fn(),
}));
vi.mock('../services/featureFlags.js', () => ({ isFeatureEnabled: async () => false }));
vi.mock('../services/currencyConverter.js', () => ({
  convertCurrency: async (amount, from, to) => {
    if (to !== 'EUR') throw new Error('Unexpected display currency');
    if (from === 'NGN') return amount / 2000;
    if (from === 'USD') return amount * 0.9;
    throw new Error('No rate');
  },
}));
const { getReferralDashboard } = await import('../services/rewardsEngine.js');

describe('historical referral currency display', () => {
  it('converts each original currency even after the campaign is paused', async () => {
    const view = await getReferralDashboard('u1');
    expect(view.totals).toMatchObject({ currency: 'EUR', paidCash: 1, pendingCash: 2.7 });
    expect(view.people[0].cashEarned).toBe(3.7);
    expect(view.people[0].name).toBe('Referral 1');
  });
});
