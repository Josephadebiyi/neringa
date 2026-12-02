import { expect,it,vi } from 'vitest';
vi.mock('../services/rewardsEngine.js',()=>({getActiveCampaign:async()=>null,getCampaignBudget:vi.fn(),kycWithinCampaign:()=>true,listCampaigns:async()=>[]}));
vi.mock('../services/featureFlags.js',()=>({isFeatureEnabled:async()=>false}));
vi.mock('../lib/postgres/db.js',()=>({query:vi.fn()}));
import {rewardUserDetail} from '../services/adminRewardsMonitoring.js';
it('uses one query at a time for the diagnostic transaction client',async()=>{
 let busy=false,calls=0;
 const db={serial:true,query:async(sql)=>{
  if(busy)throw Error('Concurrent queries on a single client');
  busy=true;calls++;await Promise.resolve();
  try {
   if(sql.startsWith('SELECT id, first_name'))return {rows:[{id:'user-id',country:'NG',kyc_status:'approved'}]};
   if(sql.includes('COUNT(*)::int AS count'))return {rows:[{count:0}]};
   return {rows:[]};
  }finally{busy=false;}
 }};
 const detail=await rewardUserDetail('user-id',db);
 expect(detail.user.id).toBe('user-id');
 expect(detail.welcomeStatus).toContain('disabled');
 expect(calls).toBeGreaterThan(8);
});
