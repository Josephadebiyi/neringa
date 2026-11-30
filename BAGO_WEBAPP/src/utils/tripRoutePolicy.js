const norm = value => String(value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
export function routeKind(from, to) {
    if (!from?.countryCode || !to?.countryCode) return null;
    if (norm(from.countryCode) !== norm(to.countryCode)) return 'international';
    const a = norm(from.region), b = norm(to.region);
    if (a && b && a !== b) return 'intercity';
    if ((a && a === b) || (norm(from.city) && norm(from.city) === norm(to.city))) return 'local';
    return 'intercity';
}
export function routeDistanceKm(from, to) {
    const coords = [from?.lat, from?.lng, to?.lat, to?.lng];
    if (coords.some(v => v == null || v === '' || !Number.isFinite(Number(v)))) return null;
    const [lat1, lon1, lat2, lon2] = coords.map(Number);
    if (Math.abs(lat1)>90 || Math.abs(lat2)>90 || Math.abs(lon1)>180 || Math.abs(lon2)>180) return null;
    const [a,b,c,d] = coords.map(v => Number(v)*Math.PI/180);
    const h = Math.sin((c-a)/2)**2 + Math.cos(a)*Math.cos(c)*Math.sin((d-b)/2)**2;
    return 6371*2*Math.asin(Math.sqrt(Math.max(0, Math.min(1,h))));
}
export function needsTripProof(kind, transport, business = false) {
    return !business && (kind === 'international' || ['flight','airplane'].includes(norm(transport)));
}
export function transportFitsRoute(transport, kind, distance) {
    if (!transport.kinds.includes(kind)) return false;
    return transport.key !== 'flight' || (distance != null && distance >= 200);
}
