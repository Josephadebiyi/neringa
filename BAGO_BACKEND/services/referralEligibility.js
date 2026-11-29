// Cash wallet and confirmed processor payments count. Shipping credits do not.
export function isRealSpendFunding(funding) {
  if (!funding || funding.status !== 'consumed') return false;
  const cash = Number(funding.wallet_amount || 0) + Number(funding.charge_amount || 0);
  return Number.isFinite(cash) && cash > 0;
}
export function referralMilestoneEligible(milestone, { kycApproved, completedCount = 0, completedCharges = 0, realSpend = false, appActivity = false }) {
  if (['kyc_verified', 'verified_active_friend'].includes(milestone.key)) return kycApproved && appActivity;
  if (milestone.key === 'first_real_spend') return kycApproved && realSpend;
  return completedCount > 0 && completedCharges >= Number(milestone.cumulative_partner_charges || 0);
}
