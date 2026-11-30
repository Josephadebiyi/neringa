import api from '../api';
const cache = new Map(), pending = new Map();
const normalize = v => String(v || '').trim().toLowerCase();
export function getPlaceCoordinates(city, country = '') {
    const query = [city,country].filter(Boolean).filter((v,i,a)=>!i || !normalize(a[0]).includes(normalize(v))).join(', ');
    const key = normalize(query);
    if (!key) return Promise.resolve(null);
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    if (pending.has(key)) return pending.get(key);
    const work = (async()=>{
        const res = await api.get('/api/bago/v2/places/autocomplete',{params:{input:query,lang:'en'}});
        const suggestions = res.data?.data?.suggestions || [];
        const aliases = {uk:'united kingdom',usa:'united states'};
        const nation = aliases[normalize(country)] || normalize(country);
        const relevant = country ? suggestions.filter(p=>normalize(p.country)===nation || normalize(p.countryCode)===nation) : suggestions;
        const best = relevant.find(p=>normalize(p.primary)===normalize(String(city).split(',')[0])) || relevant[0];
        if (!best) return null;
        const place = best.lat != null && best.lng != null ? best : (await api.get('/api/bago/v2/places/details',{params:{placeId:best.placeId,lang:'en'}})).data?.data;
        const lat=Number(place?.lat),lng=Number(place?.lng);
        if (place?.lat==null || place?.lng==null || !Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180) return null;
        const point={lat,lng}; cache.set(key,point); if(cache.size>128)cache.delete(cache.keys().next().value); return point;
    })().catch(()=>null).finally(()=>pending.delete(key));
    pending.set(key,work);return work;
}
