import 'dotenv/config';
import {autocomplete} from '../services/placesProxy.js';
const configuredProvider=process.env.ADDRESS_SEARCH_PROVIDER||'photon';
const base=process.env.PHOTON_BASE_URL||'https://photon.komoot.io/';
const result={configuredProvider,photonHost:(()=>{try{return new URL(base).hostname}catch{return 'INVALID_URL'}})(),geoapifyKeyPresent:Boolean(process.env.GEOAPIFY_API_KEY),googleKeyPresent:Boolean(process.env.GOOGLE_MAPS_API_KEY),nodeVersion:process.version};
try {const r=await autocomplete({input:'Lagos Nigeria',language:'en'});result.appLookup={ok:true,provider:r.provider,suggestions:r.suggestions?.length||0};}
catch(error){result.appLookup={ok:false,status:error.statusCode||null,code:error.code||error.name,message:'Configured address lookup failed.'};}
try {
 const u=new URL('api/',base.endsWith('/')?base:`${base}/`);u.searchParams.set('q','Lagos Nigeria');u.searchParams.set('limit','2');u.searchParams.set('lang','en');
 const r=await fetch(u,{headers:{'User-Agent':'Bago/2.0 (+https://sendwithbago.com)'},signal:AbortSignal.timeout(10000)});
 result.photonUpstream={ok:r.ok,status:r.status};
 if(r.ok){const data=await r.json();result.photonUpstream.results=data.features?.length||0;}
}catch(error){result.photonUpstream={ok:false,error:error.cause?.code||error.name};}
console.log(JSON.stringify(result,null,2));
