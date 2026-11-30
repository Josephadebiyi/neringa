import React, { useEffect, useId, useRef, useState } from 'react';
import api from '../api';

export default function PlaceSearch({ value = '', onChange, label, placeholder = 'Search a city, town, district or address' }) {
    const id = useId();
    const [query, setQuery] = useState(value);
    const [items, setItems] = useState([]);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const sequence = useRef(0);
    const mounted = useRef(true);
    const session = useRef(globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    useEffect(() => { if (value) setQuery(value); }, [value]);
    useEffect(() => {
        const seq = ++sequence.current;
        if (query.trim().length < 2 || query === value) { setItems([]); setLoading(false); return; }
        const timer = setTimeout(async () => {
            setLoading(true); setError('');
            try {
                const res = await api.get('/api/bago/v2/places/autocomplete', { params: { input: query.trim(), sessionToken: session.current, lang: 'en' } });
                if (mounted.current && seq === sequence.current) setItems(res.data?.data?.suggestions || []);
            } catch { if (mounted.current && seq === sequence.current) setError('Location search is unavailable. Try again.'); }
            finally { if (mounted.current && seq === sequence.current) setLoading(false); }
        }, 350);
        return () => clearTimeout(timer);
    }, [query, value]);
    const select = async item => {
        const seq = ++sequence.current;
        setLoading(true); setError('');
        try {
            const res = await api.get('/api/bago/v2/places/details', { params: { placeId: item.placeId, sessionToken: session.current, lang: 'en' } });
            if (!mounted.current || seq !== sequence.current) return;
            const p = res.data?.data;
            if (!p?.countryCode || !p?.country || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lng))) throw Error();
            const place = { ...p, city: p.city || p.primary, name: p.primary || p.formatted?.split(',')[0], formatted: p.formatted || item.description };
            setQuery(place.formatted); setItems([]); onChange(place);
            session.current = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
        } catch { if (mounted.current) setError('Choose that location again. Its address could not be verified.'); }
        finally { if (mounted.current) setLoading(false); }
    };
    return <div className="relative space-y-2">
        <label htmlFor={id} className="block text-sm font-semibold text-gray-600">{label}</label>
        <input id={id} autoComplete="off" role="combobox" aria-expanded={items.length>0} aria-controls={`${id}-results`} value={query} placeholder={placeholder}
            onChange={e => { setQuery(e.target.value); if (value) onChange(null); }}
            className="w-full rounded-2xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-900 focus:border-[#5845D8]" />
        {loading && <p role="status" className="text-xs text-gray-500">Finding locations…</p>}
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        {items.length>0 && <ul id={`${id}-results`} role="listbox" className="absolute z-50 max-h-72 w-full overflow-auto rounded-xl border bg-white shadow-lg">
            {items.map(item => <li key={item.placeId}><button type="button" role="option" aria-selected="false" onClick={() => select(item)} className="w-full p-3 text-left text-sm hover:bg-purple-50">
                <span className="mr-2">{String(item.countryCode || '').toUpperCase().replace(/[A-Z]/g, c => String.fromCodePoint(127397+c.charCodeAt(0)))}</span>
                <span className="font-semibold">{item.primary}</span><span className="block pl-7 text-xs text-gray-500">{item.secondary || item.description}</span>
            </button></li>)}
        </ul>}
    </div>;
}
