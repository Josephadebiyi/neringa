import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import api from '../../api';
import { Plane, Trash2, Edit3, Plus, Weight, RefreshCw, X, ChevronDown, TrendingUp, RotateCcw, History, Calendar, Share2 } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import JourneyMap from '../JourneyMap';

const HISTORY_STATUSES = new Set(['completed', 'cancelled', 'canceled', 'declined', 'expired', 'history']);

function isHistoryTrip(trip) {
    const status = (trip.status || '').toLowerCase();
    if (HISTORY_STATUSES.has(status)) return true;
    const endDate = trip.arrivalDate || trip.departureDate;
    if (endDate) {
        const end = new Date(endDate);
        if (!isNaN(end)) {
            const today = new Date();
            return end < new Date(today.getFullYear(), today.getMonth(), today.getDate());
        }
    }
    return false;
}

const LEGACY_BATCH_WINDOW_MS = 30 * 60 * 1000;

// Trips created before batchId existed have no recorded link to the
// submission they came from. Reconstruct their probable batches by
// clustering same-route/same-price trips whose createdAt timestamps land
// close together — the signature of one multi-date submission (all
// inserted back-to-back in a single request). Purely a display-time
// heuristic — mirrors the same logic on the admin side.
function clusterLegacyTrips(trips) {
    const submissionKey = (t) =>
        [t.fromLocation, t.toLocation, t.travelMeans, t.pricePerKg, t.currency].join('|');

    const sorted = [...trips].sort((a, b) => {
        const keyA = submissionKey(a);
        const keyB = submissionKey(b);
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        return new Date(a.createdAt) - new Date(b.createdAt);
    });

    const clusters = [];
    let currentKey = null;
    let lastCreatedAt = null;
    for (const trip of sorted) {
        const key = submissionKey(trip);
        const createdAt = new Date(trip.createdAt).getTime();
        const withinWindow = lastCreatedAt != null && createdAt - lastCreatedAt <= LEGACY_BATCH_WINDOW_MS;
        if (key === currentKey && withinWindow) {
            clusters[clusters.length - 1].push(trip);
        } else {
            clusters.push([trip]);
            currentKey = key;
        }
        lastCreatedAt = createdAt;
    }
    return clusters;
}

// Groups trips posted together from one multi-date submission (same batchId)
// into a single card with a date count, instead of one card per date.
// Legacy (pre-batchId) trips are clustered heuristically via
// clusterLegacyTrips; anything left over forms its own singleton batch.
function groupTripsByBatch(trips) {
    const explicitGroups = new Map();
    const legacyTrips = [];
    for (const trip of trips) {
        const batchId = trip.batchId;
        if (batchId) {
            if (!explicitGroups.has(batchId)) explicitGroups.set(batchId, []);
            explicitGroups.get(batchId).push(trip);
        } else {
            legacyTrips.push(trip);
        }
    }

    const allGroups = [...explicitGroups.values(), ...clusterLegacyTrips(legacyTrips)];

    return allGroups.map((group) => {
        group.sort((a, b) => new Date(a.departureDate) - new Date(b.departureDate));
        const first = group[0];
        const statuses = new Set(group.map(t => t.status));
        return {
            ...first,
            batchId: first.batchId || first._id || first.id,
            tripIds: group.map(t => t._id || t.id),
            dateCount: group.length,
            dates: group.map(t => ({ id: t._id || t.id, departureDate: t.departureDate, arrivalDate: t.arrivalDate, status: t.status })),
            status: statuses.size === 1 ? first.status : 'mixed',
        };
    });
}

function formatPayoutStatus(raw) {
    switch ((raw || '').trim().toLowerCase()) {
        case 'paid': return 'Paid out';
        case 'partially_paid': return 'Partially paid';
        case 'pending': return 'Pending';
        default: return raw || 'Pending';
    }
}

export default function Trips() {
    const { t } = useLanguage();
    const navigate = useNavigate();
    const location = useLocation();
    const [trips, setTrips] = useState([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState(null);
    const [editingTrip, setEditingTrip] = useState(null);
    const [isUpdating, setIsUpdating] = useState(false);
    const [deleteConfirmId, setDeleteConfirmId] = useState(null);
    const [expandedTripId, setExpandedTripId] = useState(null);
    const [expandedDatesId, setExpandedDatesId] = useState(null);

    const [fromLocation, setFromLocation] = useState('');
    const [toLocation, setToLocation] = useState('');
    const [departureDate, setDepartureDate] = useState('');
    const [arrivalDate, setArrivalDate] = useState('');
    const [availableKg, setAvailableKg] = useState('');
    const [travelMeans, setTravelMeans] = useState('airplane');

    useEffect(() => { fetchMyTrips(); }, []);

    // Lets a transaction row elsewhere (Wallet & Earnings) deep-link into a
    // specific trip via /dashboard?tab=trips&tripId=<id> instead of only
    // being reachable by scrolling to it in this tab's own list.
    useEffect(() => {
        const params = new URLSearchParams(location.search);
        const tripId = params.get('tripId');
        if (!tripId || trips.length === 0) return;
        const match = trips.find(t => (t._id || t.id) === tripId);
        if (match) {
            setExpandedTripId(tripId);
            params.delete('tripId');
            const query = params.toString();
            navigate(`${location.pathname}${query ? `?${query}` : ''}`, { replace: true });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [trips, location.search]);

    const fetchMyTrips = async () => {
        setLoading(true);
        setFetchError(null);
        try {
            const res = await api.get('/api/bago/MyTrips');
            setTrips(res.data?.trips || res.data?.data || []);
        } catch (err) {
            // Previously swallowed silently — any failure (network blip,
            // slow/cold-starting backend, a 403, a 500) rendered as "no
            // trips" with zero indication anything went wrong.
            setFetchError(err.response?.data?.message || 'Could not load your trips. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    const handleDeleteTrip = async (id) => {
        try {
            const response = await api.delete(`/api/bago/Trip/${id}`);
            if (response.status === 200 || response.status === 204) {
                setTrips(prev => prev.filter(t => t.id !== id && t._id !== id));
                setDeleteConfirmId(null);
            }
        } catch (err) {
            if (err.response && err.response.status !== 200 && err.response.status !== 204) {
                alert('Failed to delete trip. Please try again.');
            } else {
                setTrips(prev => prev.filter(t => t.id !== id && t._id !== id));
                setDeleteConfirmId(null);
            }
        }
    };

    // Deletes every date in a multi-date posting at once (the card-level
    // "Delete" action). Removing just one date is handled separately by
    // handleDeleteTrip via the per-date "×" button in the expanded list.
    const handleDeleteBatch = async (tripIds) => {
        const results = await Promise.allSettled(tripIds.map(id => api.delete(`/api/bago/Trip/${id}`)));
        const deletedIds = tripIds.filter((_, i) => results[i].status === 'fulfilled');
        const failedCount = tripIds.length - deletedIds.length;
        if (deletedIds.length) {
            setTrips(prev => prev.filter(t => !deletedIds.includes(t._id || t.id)));
        }
        if (failedCount > 0) {
            alert(`${failedCount} date${failedCount > 1 ? 's' : ''} could not be deleted (likely already booked). The rest were removed.`);
        }
        setDeleteConfirmId(null);
    };

    const startEditing = (group) => {
        setEditingTrip(group);
        setFromLocation(group.fromLocation || '');
        setToLocation(group.toLocation || '');
        setDepartureDate(group.departureDate ? new Date(group.departureDate).toISOString().split('T')[0] : '');
        setArrivalDate(group.arrivalDate ? new Date(group.arrivalDate).toISOString().split('T')[0] : '');
        setAvailableKg(group.availableKg || '');
        setTravelMeans(group.travelMeans || 'airplane');
    };

    const handleUpdateTrip = async (e) => {
        e.preventDefault();
        const isBatchEdit = (editingTrip?.dateCount || 1) > 1;
        if (!fromLocation || !toLocation || !availableKg || (!isBatchEdit && (!departureDate || !arrivalDate))) {
            alert('All fields are required.');
            return;
        }
        setIsUpdating(true);
        try {
            if (isBatchEdit) {
                // Shared fields only — each date keeps its own departure/arrival,
                // managed individually via the per-date remove action instead.
                await Promise.all(editingTrip.tripIds.map(id => api.put(`/api/bago/Trip/${id}`, {
                    fromLocation, toLocation, availableKg: parseFloat(availableKg), travelMeans,
                })));
            } else {
                await api.put(`/api/bago/Trip/${editingTrip._id}`, {
                    fromLocation, toLocation, departureDate, arrivalDate,
                    availableKg: parseFloat(availableKg), travelMeans,
                });
            }
            setEditingTrip(null);
            fetchMyTrips();
        } catch (err) {
            alert(err.response?.data?.message || 'Failed to update trip. Please try again.');
        } finally {
            setIsUpdating(false);
        }
    };

    const handleRemoveDate = async (dateId) => {
        if (!window.confirm('Remove this date from the posting? This deletes just this one date, keeping the rest.')) return;
        await handleDeleteTrip(dateId);
    };

    const handleRedoTrip = (trip) => {
        navigate('/post-trip', {
            state: {
                redoTrip: {
                    fromLocation: trip.fromLocation || '',
                    toLocation: trip.toLocation || '',
                    fromCountry: trip.fromCountry || '',
                    toCountry: trip.toCountry || '',
                    travelMeans: trip.travelMeans || 'airplane',
                    availableKg: trip.availableKg || '',
                },
            },
        });
    };

    if (loading) return <div className="flex justify-center p-20"><RefreshCw className="animate-spin text-[#5845D8]" size={40} /></div>;

    const groupedTrips = groupTripsByBatch(trips);
    // A posting only moves to history once every date within it is done —
    // one upcoming date keeps the whole card active.
    const activeTrips  = groupedTrips.filter(g => !g.dates.every(isHistoryTrip));
    const historyTrips = groupedTrips.filter(g =>  g.dates.every(isHistoryTrip));

    const TripCard = ({ trip, isHistory }) => {
        const tripId = trip._id || trip.id;
        const isBatch = (trip.dateCount || 1) > 1;
        const datesOpen = expandedDatesId === tripId;
        return (
            <div className={`rounded-[20px] border shadow-sm overflow-hidden transition-all ${isHistory ? 'bg-gray-50 border-gray-100 opacity-70' : 'bg-white border-gray-100 hover:shadow-md hover:-translate-y-0.5'}`}>
                {/* Top — boarding pass header */}
                <div className={`px-5 pt-5 pb-5 relative overflow-hidden ${isHistory ? 'bg-[#5845D8]/70' : 'bg-[#5845D8]'}`}>
                    <div className="absolute top-0 right-0 w-24 h-24 bg-[#5845D8]/15 rounded-full blur-3xl -mr-12 -mt-12 pointer-events-none" />

                    <div className="flex items-center justify-between mb-4 relative z-10">
                        <div className="flex items-center gap-1.5">
                            <div className="flex items-center gap-1.5 bg-[#5845D8]/20 border border-[#5845D8]/30 rounded-full px-2.5 py-1">
                                <Plane size={9} className="text-[#9B8EF5]" />
                                <span className="text-[7px] text-[#9B8EF5] font-black uppercase tracking-widest">
                                    {t(trip.travelMeans?.toLowerCase()) || trip.travelMeans || 'Flight'}
                                </span>
                            </div>
                            {isBatch && (
                                <div className="bg-white/15 border border-white/20 rounded-full px-2 py-1">
                                    <span className="text-[7px] text-white font-black uppercase tracking-widest">×{trip.dateCount} dates</span>
                                </div>
                            )}
                        </div>
                        <span className={`text-[7px] font-black uppercase tracking-widest px-2 py-1 rounded-full ${
                            trip.status === 'completed' ? 'bg-green-500/20 text-green-400' :
                            trip.status === 'active'    ? 'bg-emerald-500/20 text-emerald-400' :
                            trip.status === 'mixed'     ? 'bg-purple-500/20 text-purple-300' :
                            isHistory                   ? 'bg-gray-500/20 text-gray-400' :
                            'bg-amber-500/20 text-amber-400'
                        }`}>
                            {isHistory && trip.status !== 'completed' ? 'History' : (trip.status || 'Active')}
                        </span>
                    </div>

                    <div className="flex items-center justify-between relative z-10">
                        <div>
                            <p className="text-white text-[28px] font-black tracking-tighter leading-none">
                                {(trip.fromLocation || '').split(',')[0].slice(0, 3).toUpperCase() || 'ORG'}
                            </p>
                            <p className="text-white/35 text-[8px] font-bold mt-1 truncate max-w-[80px] uppercase">
                                {(trip.fromLocation || '').split(',')[0] || '—'}
                            </p>
                            <p className="text-[#9B8EF5] text-[8px] font-black mt-1.5">
                                {trip.departureDate
                                    ? new Date(trip.departureDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' })
                                    : '—'}
                            </p>
                        </div>
                        <div className="flex flex-1 items-center mx-3 gap-1.5">
                            <div className="flex-1 border-t border-dashed border-white/10" />
                            <div className="w-7 h-7 bg-[#5845D8] rounded-full flex items-center justify-center shadow-lg shadow-[#5845D8]/40 flex-shrink-0">
                                <Plane size={12} className="text-white" />
                            </div>
                            <div className="flex-1 border-t border-dashed border-white/10" />
                        </div>
                        <div className="text-right">
                            <p className="text-white text-[28px] font-black tracking-tighter leading-none">
                                {(trip.toLocation || '').split(',')[0].slice(0, 3).toUpperCase() || 'DST'}
                            </p>
                            <p className="text-white/35 text-[8px] font-bold mt-1 truncate max-w-[80px] uppercase text-right">
                                {(trip.toLocation || '').split(',')[0] || '—'}
                            </p>
                            <p className="text-[#9B8EF5] text-[8px] font-black mt-1.5 text-right">
                                {trip.arrivalDate
                                    ? new Date(trip.arrivalDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' })
                                    : '—'}
                            </p>
                        </div>
                    </div>
                </div>

                {/* Tear line */}
                <div className="flex items-center">
                    <div className="w-4 h-4 rounded-full bg-[#F5F4FC] -ml-2 flex-shrink-0 border-r border-gray-100" />
                    <div className="flex-1 border-t border-dashed border-gray-200" />
                    <div className="w-4 h-4 rounded-full bg-[#F5F4FC] -mr-2 flex-shrink-0 border-l border-gray-100" />
                </div>

                {/* Bottom details */}
                <div className="px-5 pt-3 pb-4">
                    <div className="grid grid-cols-3 gap-2 mb-3">
                        <div>
                            <p className="text-[7px] text-gray-400 font-black uppercase tracking-widest mb-0.5">{t('availableSpace')}</p>
                            <div className="flex items-center gap-1">
                                <Weight size={10} className="text-[#5845D8]/60" />
                                <p className="text-[#111827] font-black text-[11px]">{trip.availableKg} KG</p>
                            </div>
                        </div>
                        {trip.travelerEarnings > 0 && (
                            <div>
                                <p className="text-[7px] text-gray-400 font-black uppercase tracking-widest mb-0.5">Earnings</p>
                                <div className="flex items-center gap-1">
                                    <TrendingUp size={10} className="text-green-500" />
                                    <p className="text-green-600 font-black text-[11px]">{trip.currency || 'USD'} {Number(trip.travelerEarnings).toFixed(2)}</p>
                                </div>
                            </div>
                        )}
                        {trip.payoutStatus && (
                            <div>
                                <p className="text-[7px] text-gray-400 font-black uppercase tracking-widest mb-0.5">Payout</p>
                                <p className={`font-black text-[10px] ${trip.payoutStatus === 'paid' ? 'text-green-600' : trip.payoutStatus === 'partially_paid' ? 'text-yellow-600' : 'text-gray-400'}`}>
                                    {formatPayoutStatus(trip.payoutStatus)}
                                </p>
                            </div>
                        )}
                    </div>

                    {isBatch && (
                        <>
                            <button
                                onClick={() => setExpandedDatesId(prev => prev === tripId ? null : tripId)}
                                className="w-full flex items-center justify-center gap-1.5 py-2 mb-2 rounded-xl bg-[#5845D8]/8 hover:bg-[#5845D8]/15 transition-colors text-[8px] font-black text-[#5845D8] uppercase tracking-widest"
                            >
                                <Calendar size={11} />
                                <span>Manage Dates ({trip.dateCount})</span>
                                <ChevronDown size={11} className={`transition-transform ${datesOpen ? 'rotate-180' : ''}`} />
                            </button>
                            {datesOpen && (
                                <div className="mb-3 space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
                                    {trip.dates.map(d => (
                                        <div key={d.id} className="flex items-center justify-between bg-gray-50 rounded-lg px-3 py-2">
                                            <div className="flex items-center gap-2">
                                                <span className="text-[10px] font-bold text-[#111827]">
                                                    {new Date(d.departureDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' })}
                                                </span>
                                                <span className={`text-[7px] font-black uppercase px-1.5 py-0.5 rounded-full ${
                                                    d.status === 'active' ? 'bg-emerald-100 text-emerald-600' :
                                                    d.status === 'declined' ? 'bg-red-100 text-red-600' :
                                                    'bg-amber-100 text-amber-600'
                                                }`}>
                                                    {d.status === 'pending_admin_review' ? 'pending' : d.status}
                                                </span>
                                            </div>
                                            <button
                                                onClick={() => handleRemoveDate(d.id)}
                                                className="p-1 text-red-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-all"
                                                title="Remove this date"
                                            >
                                                <X size={12} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </>
                    )}

                    {!isHistory && !['pending_admin_review','rejected','cancelled'].includes(String(trip.status).toLowerCase()) && <button type="button" onClick={async()=>{
                        const url=`https://sendwithbago.com/trip/${encodeURIComponent(tripId)}`;
                        try { if(navigator.share) await navigator.share({title:'Book a delivery on my Bago trip',url}); else if(navigator.clipboard?.writeText) {await navigator.clipboard.writeText(url); alert('Trip link copied.');} else {window.prompt('Copy your trip link',url);} }
                        catch(error){if(error.name!=='AbortError')window.prompt('Copy your trip link',url);}
                    }} className="mb-3 flex w-full items-center justify-center gap-2 rounded-xl border py-2 text-sm font-semibold text-[#5845D8]"><Share2 size={15}/>Share trip</button>}
                    <button
                        onClick={() => setExpandedTripId(expandedTripId === tripId ? null : tripId)}
                        className="w-full flex items-center justify-center gap-1.5 py-2 mb-3 rounded-xl bg-gray-50 hover:bg-gray-100 transition-colors text-[8px] font-black text-gray-400 uppercase tracking-widest"
                    >
                        <span>Route Map</span>
                        <ChevronDown size={11} className={`transition-transform ${expandedTripId === tripId ? 'rotate-180' : ''}`} />
                    </button>

                    {expandedTripId === tripId && (
                        <div className="mb-3">
                            <JourneyMap
                                fromCity={trip.fromLocation}
                                fromCountry={trip.fromCountry || ''}
                                toCity={trip.toLocation}
                                toCountry={trip.toCountry || ''}
                                travelMeans={trip.travelMeans || 'airplane'}
                                status={trip.status}
                                departureDate={trip.departureDate}
                                arrivalDate={trip.arrivalDate}
                            />
                        </div>
                    )}

                    {/* Actions */}
                    {isHistory ? (
                        <button
                            onClick={() => handleRedoTrip(trip)}
                            className="w-full flex items-center justify-center gap-2 py-2.5 bg-[#5845D8]/8 border border-[#5845D8]/20 rounded-xl text-[10px] font-black text-[#5845D8] uppercase tracking-widest hover:bg-[#5845D8]/15 transition-all"
                        >
                            <RotateCcw size={13} />
                            Redo Trip
                        </button>
                    ) : deleteConfirmId === tripId ? (
                        <div className="flex gap-2 bg-red-50 rounded-xl p-3 border border-red-100 animate-in fade-in duration-150">
                            <p className="text-[9px] font-black text-red-600 uppercase tracking-wider flex-1">
                                {isBatch ? `Delete this posting and all ${trip.dateCount} dates?` : 'Delete this trip?'}
                            </p>
                            <button
                                onClick={() => isBatch ? handleDeleteBatch(trip.tripIds) : handleDeleteTrip(tripId)}
                                className="px-3 py-1.5 bg-red-500 text-white rounded-lg text-[9px] font-black uppercase tracking-wider"
                            >
                                Yes, Delete
                            </button>
                            <button onClick={() => setDeleteConfirmId(null)} className="px-3 py-1.5 bg-white text-gray-500 rounded-lg text-[9px] font-black uppercase tracking-wider border border-gray-100">
                                Cancel
                            </button>
                        </div>
                    ) : (
                        <div className="flex gap-2">
                            <button
                                onClick={() => startEditing(trip)}
                                className="flex-1 flex items-center justify-center gap-2 py-2.5 border border-gray-100 rounded-xl text-[10px] font-black text-[#111827] uppercase tracking-widest hover:bg-gray-50 transition-all"
                            >
                                <Edit3 size={13} /> {t('edit')}
                            </button>
                            <button
                                onClick={() => setDeleteConfirmId(tripId)}
                                className="flex-1 flex items-center justify-center gap-2 py-2.5 border border-red-50 rounded-xl text-[10px] font-black text-red-500 uppercase tracking-widest hover:bg-red-50 transition-all"
                            >
                                <Trash2 size={13} /> {t('delete')}
                            </button>
                        </div>
                    )}
                </div>
            </div>
        );
    };

    return (
        <div className="space-y-6 font-sans">
            <div className="flex items-center justify-between mb-8 px-1">
                <div>
                    <h2 className="text-lg font-black text-[#111827] tracking-tight uppercase">{t('myTrips')}</h2>
                    <p className="text-gray-400 font-bold text-[10px] uppercase tracking-widest opacity-70">{t('manageFlightBusRoutes')}</p>
                </div>
                <button
                    onClick={() => navigate('/post-trip')}
                    className="flex items-center gap-2 bg-[#5845D8] text-white px-4 py-2.5 rounded-xl font-black hover:bg-[#4838B5] transition-all shadow-md shadow-[#5845D8]/20 text-[10px] uppercase tracking-widest"
                >
                    <Plus size={14} />
                    <span>{t('postNewTrip')}</span>
                </button>
            </div>

            {activeTrips.length === 0 && historyTrips.length === 0 ? (
                <div className="bg-white rounded-[24px] p-12 text-center border border-dashed border-gray-100 shadow-sm">
                    <div className="w-14 h-14 bg-gray-50 rounded-full flex items-center justify-center mx-auto mb-5 shadow-sm">
                        <Plane size={24} className="text-gray-300" />
                    </div>
                    {fetchError ? (
                        <>
                            <h3 className="text-sm font-black text-[#111827] mb-1.5 text-center uppercase tracking-tight">Could not load trips</h3>
                            <p className="text-gray-400 text-[10px] max-w-xs mx-auto mb-5 font-bold uppercase tracking-wider opacity-60 leading-relaxed">{fetchError}</p>
                            <button
                                onClick={fetchMyTrips}
                                className="text-[10px] font-black uppercase tracking-widest text-[#5845D8] hover:text-[#4838B5] transition-colors"
                            >
                                Retry
                            </button>
                        </>
                    ) : (
                        <>
                            <h3 className="text-sm font-black text-[#111827] mb-1.5 text-center uppercase tracking-tight">{t('noActiveTrips')}</h3>
                            <p className="text-gray-400 text-[10px] max-w-xs mx-auto mb-8 font-bold uppercase tracking-wider opacity-60 leading-relaxed">{t('noActiveTripsDesc')}</p>
                        </>
                    )}
                </div>
            ) : (
                <>
                    {activeTrips.length > 0 && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                            {activeTrips.map(trip => <TripCard key={trip._id || trip.id} trip={trip} isHistory={false} />)}
                        </div>
                    )}

                    {historyTrips.length > 0 && (
                        <div className="space-y-4">
                            <div className="flex items-center gap-2 px-1 pt-2">
                                <History size={14} className="text-gray-400" />
                                <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Trip History</h3>
                                <div className="flex-1 border-t border-gray-100 ml-2" />
                                <span className="text-[9px] font-bold text-gray-300">{historyTrips.length} trips</span>
                            </div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                                {historyTrips.map(trip => <TripCard key={trip._id || trip.id} trip={trip} isHistory={true} />)}
                            </div>
                        </div>
                    )}
                </>
            )}

            {/* Edit Trip Modal */}
            {editingTrip && (
                <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[100] flex items-center justify-center p-6 font-sans">
                    <div className="bg-white w-full max-w-md rounded-[32px] overflow-hidden shadow-2xl animate-in zoom-in-95 duration-200 border border-gray-100">
                        <div className="p-6 border-b border-gray-50 flex justify-between items-center bg-gray-50/30">
                            <div>
                                <h3 className="text-xl font-black text-[#111827] uppercase tracking-tight">{t('editTrip')}</h3>
                                {(editingTrip.dateCount || 1) > 1 && (
                                    <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mt-1">
                                        Applies to all {editingTrip.dateCount} dates in this posting. Manage individual dates from the card.
                                    </p>
                                )}
                            </div>
                            <button onClick={() => setEditingTrip(null)} className="p-1.5 hover:bg-white rounded-full transition-colors text-gray-400 hover:text-gray-600"><X size={20} /></button>
                        </div>
                        <form onSubmit={handleUpdateTrip} className="p-6 space-y-5">
                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                    <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('originCity')}</label>
                                    <input type="text" value={fromLocation} onChange={e => setFromLocation(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all" placeholder="City, Country" />
                                </div>
                                <div className="space-y-1.5">
                                    <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('arrivalCity')}</label>
                                    <input type="text" value={toLocation} onChange={e => setToLocation(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all" placeholder="City, Country" />
                                </div>
                            </div>
                            {(editingTrip.dateCount || 1) <= 1 && (
                                <div className="grid grid-cols-2 gap-4">
                                    <div className="space-y-1.5">
                                        <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('departureDate')}</label>
                                        <input type="date" value={departureDate} onChange={e => setDepartureDate(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all" />
                                    </div>
                                    <div className="space-y-1.5">
                                        <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('arrivalDate')}</label>
                                        <input type="date" value={arrivalDate} onChange={e => setArrivalDate(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all" />
                                    </div>
                                </div>
                            )}
                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                    <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('spaceKg')}</label>
                                    <input type="number" step="any" value={availableKg} onChange={e => setAvailableKg(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all" />
                                </div>
                                <div className="space-y-1.5">
                                    <label className="text-[8px] font-black text-gray-400 uppercase tracking-widest px-1">{t('travelMode')}</label>
                                    <select value={travelMeans} onChange={e => setTravelMeans(e.target.value)} className="w-full px-4 py-3 bg-gray-50 rounded-xl border border-transparent focus:border-[#5845D8]/20 focus:bg-white outline-none text-xs font-bold transition-all appearance-none">
                                        <option value="airplane">{t('airplane') || 'Airplane'}</option>
                                        <option value="bus">{t('bus') || 'Bus'}</option>
                                        <option value="train">{t('train') || 'Train'}</option>
                                        <option value="car">{t('car') || 'Car'}</option>
                                        <option value="ship">{t('ship') || 'Ship'}</option>
                                        <option value="other">{t('other') || 'Other'}</option>
                                    </select>
                                </div>
                            </div>
                            <button type="submit" disabled={isUpdating} className="w-full bg-[#5845D8] text-white py-4 rounded-xl font-black text-xs uppercase tracking-widest shadow-xl shadow-[#5845D8]/20 hover:bg-[#4838B5] transition-all flex items-center justify-center gap-3 mt-4">
                                {isUpdating ? <RefreshCw className="animate-spin" size={16} /> : t('updateRoute')}
                            </button>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
