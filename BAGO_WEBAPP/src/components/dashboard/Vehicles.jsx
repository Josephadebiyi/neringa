import React,{useEffect,useState} from 'react';
import api from '../../api';
export default function Vehicles(){
 const [vehicles,setVehicles]=useState([]),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const [form,setForm]=useState({vehicleType:'car',make:'',model:'',colour:'',licencePlate:''});
 const load=async()=>{try{const r=await api.get('/api/bago/v2/vehicles');setVehicles(r.data?.data||[]);setError('');}catch{setError('Vehicles could not be loaded. Check availability for your account and retry.');}};
 useEffect(()=>{load();},[]);
 const save=async e=>{e.preventDefault();if(busy)return;setBusy(true);setError('');try{await api.post('/api/bago/v2/vehicles',form);await load();setForm(f=>({...f,make:'',model:'',licencePlate:''}));}catch(e){setError(e.response?.data?.message||'Vehicle could not be saved. Please try again.');}finally{setBusy(false);}};
 return <div className="space-y-6"><h1 className="text-2xl font-bold">My vehicles</h1><p className="text-sm text-gray-500">Add any make and model. Vehicle and licence checks still apply where required.</p>
  {error&&<p role="alert" className="text-amber-700">{error} <button onClick={load} className="underline">Retry</button></p>}
  <section className="grid gap-3 md:grid-cols-2">{vehicles.map(v=><div key={v.id} className="rounded-2xl border bg-white p-4"><p className="font-bold">{v.label || `${v.make||''} ${v.model||''}`}</p><p className="text-sm">{v.vehicleType} · {v.colour || 'Colour unspecified'}</p></div>)}</section>
  <form onSubmit={save} className="space-y-4 rounded-3xl border bg-white p-6"><h2 className="text-lg font-bold">Add a vehicle</h2>
   <svg viewBox="0 0 320 130" role="img" aria-label="Illustrative vehicle preview" className="mx-auto h-32 w-full"><path d="M35 82 L55 50 L110 42 L160 16 L230 20 L270 57 L299 66 L302 100 L30 100Z" fill="#5845D8"/><path d="M169 25 L226 28 L250 54 L148 54Z" fill="#dbeafe"/><circle cx="87" cy="98" r="23" fill="#171b22"/><circle cx="87" cy="98" r="11" fill="#cbd5e1"/><circle cx="253" cy="98" r="23" fill="#171b22"/><circle cx="253" cy="98" r="11" fill="#cbd5e1"/></svg>
   <p className="text-center text-xs text-gray-500">Illustration, not an exact model rendering.</p>
   <label className="block text-sm">Vehicle type<select value={form.vehicleType} onChange={e=>setForm(f=>({...f,vehicleType:e.target.value}))} className="mt-1 block w-full rounded-xl border p-3">{['bicycle','e_bicycle','scooter','motorcycle','car','suv','van','truck'].map(t=><option key={t} value={t}>{t.replaceAll('_',' ')}</option>)}</select></label>
   {['make','model','colour','licencePlate'].map(field=><label className="block text-sm" key={field}>{field==='licencePlate'?'Licence plate':field[0].toUpperCase()+field.slice(1)}<input maxLength={field==='licencePlate'?16:60} required={['make','model'].includes(field)&&!['bicycle','e_bicycle'].includes(form.vehicleType)} value={form[field]} onChange={e=>setForm(f=>({...f,[field]:e.target.value}))} className="mt-1 block w-full rounded-xl border p-3"/></label>)}
   <button disabled={busy} className="rounded-xl bg-[#5845D8] px-5 py-3 font-bold text-white">{busy?'Saving…':'Save vehicle'}</button>
  </form></div>;
}
