import React,{useState} from 'react';
import api from '../api';
export default function ShipmentReview({requestId,status}){
 const [open,setOpen]=useState(false),[rating,setRating]=useState(5),[comment,setComment]=useState(''),[busy,setBusy]=useState(false),[done,setDone]=useState(false),[error,setError]=useState('');
 if(String(status).toLowerCase()!=='completed'||!requestId)return null;
 const submit=async()=>{if(busy||done)return;setBusy(true);setError('');try{const res=await api.post(`/api/bago/request/${encodeURIComponent(requestId)}/reviews`,{rating:Number(rating),comment});if(res.data?.success!==true)throw Error();setDone(true);}catch(e){setError(e.response?.data?.message||'Your review could not be saved. Please retry.');}finally{setBusy(false);}};
 if(done)return <p role="status" className="text-sm text-green-700">Your review has been recorded.</p>;
 return <div className="text-left"><button type="button" onClick={()=>setOpen(v=>!v)} className="text-sm font-bold text-[#5845D8]">Review delivery</button>{open&&<div className="mt-3 space-y-2 rounded-xl border bg-white p-3"><label className="block text-sm">Rating<select value={rating} onChange={e=>setRating(e.target.value)} className="ml-2 rounded border p-1">{[5,4,3,2,1].map(n=><option key={n} value={n}>{n} stars</option>)}</select></label><label className="block text-sm">Your feedback<textarea value={comment} onChange={e=>setComment(e.target.value)} maxLength={2000} className="block w-full rounded border p-2"/></label>{error&&<p role="alert" className="text-sm text-red-600">{error}</p>}<button type="button" disabled={busy} onClick={submit} className="rounded-lg bg-[#5845D8] px-3 py-2 text-sm font-bold text-white">{busy?'Saving…':'Submit review'}</button></div>}</div>;
}
