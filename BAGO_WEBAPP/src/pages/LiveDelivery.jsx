import React,{useEffect,useState,useRef} from 'react';
import {Link,useParams} from 'react-router-dom';
import {MapContainer,TileLayer,Marker,Polyline,useMap} from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import api from '../api';
import {useAuth} from '../AuthContext';
const point=p=>p&&p.lat!=null&&p.lng!=null&&Number.isFinite(Number(p.lat))&&Number.isFinite(Number(p.lng))&&Math.abs(Number(p.lat))<=90&&Math.abs(Number(p.lng))<=180?[Number(p.lat),Number(p.lng)]:null;
const icon=L.divIcon({className:'',html:'<span style="display:block;width:18px;height:18px;border:3px solid white;border-radius:50%;background:#5845D8;box-shadow:0 1px 5px #333"></span>',iconSize:[18,18]});
function Camera({points}){const map=useMap(),fitted=useRef(false);useEffect(()=>{if(fitted.current||!points.length)return;fitted.current=true;if(points.length===1||points.every(p=>p[0]===points[0][0]&&p[1]===points[0][1]))map.setView(points[0],15);else map.fitBounds(points,{padding:[40,40],maxZoom:16});},[map,points]);return null;}
export default function LiveDelivery(){
 const {requestId}=useParams(),{user,isAuthenticated,loading}=useAuth();const [record,setRecord]=useState(null),[error,setError]=useState('');
 const owner=`${user?.id||user?._id||'guest'}:${requestId}`;
 const view=record?.owner===owner?record.view:null;
 useEffect(()=>{if(!isAuthenticated)return;let alive=true,running=false;const read=async()=>{if(running||document.hidden)return;running=true;try{const r=await api.get(`/api/bago/v2/tracking/${encodeURIComponent(requestId)}`);if(alive){setRecord({owner,view:r.data?.data});setError('');}}catch(e){if(alive)setError(e.response?.status===403?'You can only track deliveries assigned to your account.':'Live tracking is unavailable or reconnecting. Last known data may be shown.');}finally{running=false;}};read();const timer=setInterval(read,10000);document.addEventListener('visibilitychange',read);return()=>{alive=false;clearInterval(timer);document.removeEventListener('visibilitychange',read);};},[requestId,isAuthenticated,owner]);
 if(!loading&&!isAuthenticated)return <div className="p-8"><Link to={`/login?redirect=${encodeURIComponent(`/live-tracking/${requestId}`)}`}>Sign in to view your delivery</Link></div>;
 const current=point(view?.current),pickup=point(view?.pickup),dropoff=point(view?.dropoff),path=(view?.path||[]).map(point).filter(Boolean),points=[pickup,dropoff,current].filter(Boolean);
 const fresh=view?.live&&view?.current?.at&&Date.now()-new Date(view.current.at).getTime()<120000;
 return <main className="mx-auto max-w-5xl space-y-4 p-4"><Link to="/dashboard?tab=shipments" className="font-bold text-[#5845D8]">← Back to shipments</Link><h1 className="text-2xl font-bold">Delivery tracking</h1><p>{view?.statusLabel||'Checking shipment…'}</p>{error&&<p role="status" className="text-amber-700">{error}</p>}
  {points.length?<MapContainer center={points[0]} zoom={14} style={{height:'65vh',minHeight:320,borderRadius:24}}><TileLayer attribution="&copy; OpenStreetMap contributors" url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"/><Camera points={points}/>{pickup&&<Marker position={pickup} icon={icon}/>} {dropoff&&<Marker position={dropoff} icon={icon}/>} {current&&<Marker position={current} icon={icon}/>} {path.length>1&&<Polyline positions={path} color="#5845D8"/>}</MapContainer>:<div className="rounded-3xl border bg-gray-50 p-10">Waiting for verified pickup or courier location. No live position has been received yet.</div>}
  <div className="rounded-2xl border p-4"><p className="font-semibold">{fresh?'Live location':'Last known location / awaiting updates'}</p>{view?.current?.at&&<p className="text-sm text-gray-500">Updated {new Date(view.current.at).toLocaleString()}</p>}{fresh&&view.etaMinutes!=null&&<p>Estimated arrival: {Math.ceil(view.etaMinutes)} min</p>}<p>{view?.traveler?.firstName||'Delivery partner'} {view?.traveler?.vehicle?.make||''} {view?.traveler?.vehicle?.model||''}</p></div>
 </main>;
}
