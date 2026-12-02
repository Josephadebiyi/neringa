import React, { useEffect, useState } from 'react';
import { Copy, Gift, Share2 } from 'lucide-react';
import api from '../../api';
import { getUserDisplayCurrency } from '../../utils/userCurrency';

const snapshots = new Map();
const money = (value, currency) => value == null ? `${currency} —` : `${currency} ${Number(value).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`;
export default function Referral({ user }) {
    const currency = getUserDisplayCurrency(user);
    const key = `${user?.id || user?._id}:${currency}`;
    const [record,setRecord] = useState(()=>({key,view:snapshots.get(key)||{}}));
    const view=record.key===key?record.view:{};
    const [loading,setLoading] = useState(false);
    const [error,setError] = useState('');
    const [notice,setNotice] = useState('');
    const [revision,setRevision] = useState(0);
    useEffect(()=>{
        let alive=true; setRecord({key,view:snapshots.get(key)||{}}); setLoading(true); setError('');
        const read=path=>api.get(path).then(r=>r.data?.data || r.data);
        Promise.allSettled([read('/api/bago/referral'),read('/api/bago/v2/rewards/referrals'),read('/api/currency/rates')]).then(results=>{
            if(!alive)return;
            const next={...(snapshots.get(key)||{})};
            ['identity','dashboard','rates'].forEach((name,i)=>{if(results[i].status==='fulfilled')next[name]=results[i].value;});
            snapshots.set(key,next); setRecord({key,view:next}); setLoading(false);
            if(results[0].status==='rejected'||results[1].status==='rejected')setError('Some rewards could not be refreshed. Your invite code and programme guide remain available.');
        });
        return()=>{alive=false;};
    },[key,revision]);
    const code=view.identity?.code || user?.referralCode || user?.referral_code || '';
    const link=code?`https://sendwithbago.com/signup?ref=${encodeURIComponent(code)}`:'';
    const table=view.rates?.baseCurrency==='USD'?view.rates.rates:null;
    const convert=(value,from)=>{
        if(value==null)return null;
        if(from===currency)return Number(value);
        const a=Number(table?.[from]),b=Number(table?.[currency]);
        return a>0&&b>0?Number(value)*b/a:null;
    };
    const programme=view.dashboard?.program;
    const guide=[
        ['Welcome shipping credit',convert(programme?.original?.welcomeCredit ?? 2000,programme?.campaignCurrency || 'NGN'),'Sign up and pass identity verification (KYC). No referral code is needed. This is shipping credit, not withdrawable cash.'],
        ['Refer a friend',convert(1000,'NGN'),'Your friend must use your link or code, pass KYC, and make a confirmed paid booking or complete a paid delivery trip. Signup or KYC alone does not qualify.'],
        ['Extra reward for real spending',convert(500,'NGN'),'Earn this after your friend completes a qualifying delivery paid with real money. Credits-only payments, refunds, cancellations and disputed transactions do not qualify.'],
    ];
    // Active campaigns are authoritative; historical/custom campaigns can have different milestones.
    for(const [index,milestone] of [[1,'verified_active_friend'],[2,'first_real_spend']]) {
        const active=programme?.milestones?.find(m=>m.key===milestone);
        if(active)guide[index][1]=convert(active.cash,programme.currency);
    }
    const totals=view.dashboard?.totals;
    const copy=async value=>{try{if(!navigator.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(value);setNotice('Copied');}catch{setNotice('Copy the link or code shown above. Clipboard access is unavailable.');}};
    const share=async()=>{try{if(navigator.share)await navigator.share({title:'Join me on Bago',url:link});else await copy(link);}catch(e){if(e.name!=='AbortError')setNotice('Sharing could not open. Use Copy link.');}};
    return <div className="space-y-6">
        <section className="rounded-3xl bg-[#5845D8] p-6 text-white">
            <Gift className="mb-4"/><h1 className="text-2xl font-bold">Bago Rewards</h1>
            <p className="mt-3">Available referral cash</p><p className="text-3xl font-bold">{money(convert(totals?.paidCash,totals?.currency),currency)}</p>
            <p className="mt-2 text-sm">Pending cash: {money(convert(totals?.pendingCash,totals?.currency),currency)}</p>
            <div className="mt-5 flex items-center justify-between rounded-xl bg-white/10 p-3"><span>{code||'Invite code unavailable'}</span><button aria-label="Copy referral code" disabled={!code} onClick={()=>copy(code)}><Copy size={18}/></button></div>
            <div className="mt-3 flex items-center gap-3 rounded-xl bg-white/10 p-3"><span className="min-w-0 flex-1 break-all text-sm">{link||'Your invite link will appear here.'}</span><button aria-label="Copy referral link" disabled={!link} onClick={()=>copy(link)}><Copy size={18}/></button></div>
        </section>
        <section className="rounded-3xl border bg-white p-6">
            <h2 className="text-xl font-bold">How Bago Rewards work</h2>
            <p className="mt-2 text-sm text-gray-500">Amounts shown in {currency}, using available exchange rates. {view.rates?.timestamp ? `Rate recorded ${new Date(view.rates.timestamp).toLocaleDateString()}.` : ''}</p>
            {programme?.welcomePaused&&<p className="mt-3 text-sm text-amber-700">Welcome bonus is currently paused. Credits already earned remain available.</p>}
            {(programme?.referralPaused||programme?.referralPartiallyPaused)&&<p className="mt-3 text-sm text-amber-700">Referral bonus is currently paused for some or all new rewards. Rewards already earned remain available.</p>}
            {guide.map(([title,amount,description],i)=> (i===0&&programme?.welcomePaused)||(i>0&&(programme?.referralPaused||programme?.referralPartiallyPaused)&&!programme.milestones?.some(m=>m.key===(i===1?'verified_active_friend':'first_real_spend'))) ? null : <div key={title} className="mt-6"><h3 className="font-bold">{i+1}. {title}</h3><p className="my-2 text-2xl font-bold text-[#5845D8]">{money(amount,currency)}</p><p className="text-sm leading-relaxed text-gray-600">{description}</p></div>)}
            <p className="mt-6 text-sm text-gray-600">Shipping credits cover eligible Bago service fees, subject to campaign limits and expiry. They cannot be withdrawn or transferred. Referral cash becomes withdrawable only after verification, checks and the holding period. Escrow and pending rewards are unavailable for withdrawal.</p>
            {view.dashboard?.enabled!==true&&<p className="mt-3 text-sm text-amber-700">This is the programme guide. No active reward campaign has been confirmed for your account; these amounts are not a credited balance.</p>}
        </section>
        <button disabled={!link} onClick={share} className="flex items-center gap-2 rounded-xl border p-3 font-bold text-[#5845D8]"><Share2 size={18}/>Share referral link</button>
        {notice&&<p role="status">{notice}</p>}
        {loading&&<p role="status" className="text-sm text-gray-500">Updating earnings…</p>}
        {error&&<p role="alert" className="text-sm text-amber-700">{error} <button onClick={()=>setRevision(v=>v+1)} className="underline">Retry</button></p>}
        <section><h2 className="text-lg font-bold">Referred users</h2>{!view.dashboard?.people?.length?<p className="mt-2 text-gray-500">No referred users to show.</p>:view.dashboard.people.map(p=><div key={p.id} className="mt-3 rounded-xl border p-4"><p className="font-semibold">{p.name}</p><p>{money(convert(p.cashEarned,totals?.currency),currency)} earned</p>{p.milestones?.map(m=><p key={m.key} className="text-sm text-gray-500">{m.label}: {m.status}</p>)}</div>)}</section>
    </div>;
}
