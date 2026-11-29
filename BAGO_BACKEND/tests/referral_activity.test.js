import {expect,it,vi} from 'vitest';
import {referralMilestoneEligible} from '../services/referralEligibility.js';
import {findReferralActivity} from '../services/referralActivity.js';
it('KYC alone and app use without KYC never unlock the first cash milestone',()=>{
  const m={key:'verified_active_friend'};
  expect(referralMilestoneEligible(m,{kycApproved:true})).toBe(false);
  expect(referralMilestoneEligible(m,{kycApproved:false,appActivity:true})).toBe(false);
  expect(referralMilestoneEligible(m,{kycApproved:true,appActivity:true})).toBe(true);
  expect(referralMilestoneEligible({key:'kyc_verified'},{kycApproved:true})).toBe(false);
});
it('app activity does not unlock the separate real-money spending milestone',()=>{
  expect(referralMilestoneEligible({key:'first_real_spend'},{kycApproved:true,appActivity:true,realSpend:false})).toBe(false);
  expect(referralMilestoneEligible({key:'first_real_spend'},{kycApproved:true,appActivity:true,realSpend:true})).toBe(true);
});
it('requires a stored paid booking or completed carrier delivery and excludes cancellations',async()=>{
  const query=vi.fn().mockResolvedValue({rows:[]});
  expect(await findReferralActivity({query},'friend','referrer')).toBeNull();
  const [sql,params]=query.mock.calls[0];
  expect(sql).toContain("sr.payment_status IN ('paid','paid_escrow','captured','released')");
  expect(sql).toContain("sr.status = 'completed'");
  expect(sql).toContain("'cancelled','rejected'");
  expect(params).toEqual(['friend','referrer']);
  query.mockResolvedValue({rows:[{id:'confirmed-booking'}]});
  expect(await findReferralActivity({query},'friend','referrer')).toBe('confirmed-booking');
});
