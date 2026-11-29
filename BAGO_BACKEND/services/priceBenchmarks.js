// Researched market rates used to suggest a traveller's price per kg.
//
// Verified entries checked 28 November 2026 from published forwarder rate pages, parcel
// services and airline excess-baggage fees (sources on each entry). They are
// indicative public prices, not an independent index: review them every few
// months and when fuel or exchange rates move a lot.
//
// How a suggestion is built for peer-to-peer carriage:
//   floor   = what cargo agents charge for the same route (air, per kg)
//   ceiling = what the airline charges the traveller for extra baggage, where known
//   suggested range sits between them: faster than cargo and hand-delivered,
//   but cheaper than the sender paying excess baggage themselves.
// Bago's own live trip prices on the route are blended in when there are enough.

import { toCountryCode } from './countryCodes.js';

export const BENCHMARKS_CHECKED_AT = '2026-11-28';

const EU = ['AT', 'BE', 'DE', 'ES', 'FR', 'IE', 'IT', 'NL', 'PT', 'FI', 'GR', 'LU'];

export const BENCHMARKS = [
  {
    id: 'gb-ng', verified: true,
    from: ['GB'], to: ['NG'], currency: 'GBP',
    cargo: { min: 6.0, max: 6.9, note: 'published UK–Lagos air cargo; County £6/kg plus £15 handling; NaijaUK £6.90/kg plus £20 handling, 5 kg minimum; volumetric charges may apply' },
    suggest: { min: 6, max: 10 },
    sources: [
      { name: 'County Cargo published FAQ', url: 'https://countycargo.com/faq' },
      { name: 'Infiniti Cargo published rates', url: 'https://www.infiniticargo.com/' },
      { name: 'NaijaUK Parcels published rates and minimums', url: 'https://www.naijaukparcels.com/' },
    ],
  },
  {
    id: 'ng-gb', verified: true,
    from: ['NG'], to: ['GB'], currency: 'NGN',
    cargo: { min: 9000, max: 13500, note: 'published Lagos–UK air rates; NaijaUK adds ₦20,000 packaging and bills at least 5 kg; services and inclusions differ' },
    suggest: { min: 9000, max: 13500 },
    sources: [
      { name: 'Infiniti Cargo Lagos–UK rates', url: 'https://www.infiniticargo.com/' },
      { name: 'NaijaUK Parcels Nigeria–UK pricing', url: 'https://www.naijaukparcels.com/' },
    ],
  },
  {
    id: 'us-ng', verified: true,
    from: ['US'], to: ['NG'], currency: 'USD',
    cargo: { min: 11, max: 11, note: 'Infiniti published USA–Lagos air rate; office pickup, doorstep delivery by arrangement; a single provider reference' },
    suggest: { min: 11, max: 12 },
    sources: [
      { name: 'Infiniti Cargo USA–Lagos published rates', url: 'https://www.infiniticargo.com/' },
    ],
  },
  {
    id: 'ca-ng',
    from: ['CA'], to: ['NG'], currency: 'CAD',
    cargo: { min: 13, max: 15, note: 'air cargo, plus a CAD 20–30 handling fee' },
    suggest: { min: 14, max: 20 },
    sources: [
      { name: 'BriCargo, Canada to Nigeria (Oct 2026)', url: 'https://bricargogroup.com/countries-we-ship-to-in-africa/shipping-from-canada-to-nigeria/' },
      { name: 'Cargo Naija, air freight from Canada', url: 'https://cargonaija.com/air-freight-from-canada-to-nigeria/' },
    ],
  },
  {
    id: 'eu-ng',
    from: EU, to: ['NG'], currency: 'EUR',
    cargo: { min: 4.5, max: 7.9, note: 'air cargo via Amsterdam about $4.80/kg airport to airport; door to door higher' },
    suggest: { min: 7, max: 12 },
    sources: [
      { name: 'ACGC indicative Amsterdam–Lagos rates', url: 'https://aircgc.com/shipping-directions/air-freight-to-nigeria/' },
      { name: 'Hezelinks EU to Nigeria (older)', url: 'https://hezelinks.com/cargo-shipping-from-european-union-to-nigeria/' },
    ],
  },
  {
    id: 'gb-gh',
    from: ['GB'], to: ['GH'], currency: 'GBP',
    cargo: { min: 3.1, max: 5.0, note: 'airport to airport; door to door is £10–13/kg' },
    suggest: { min: 5, max: 9 },
    sources: [
      { name: 'Tudor Freight, UK to Ghana', url: 'https://tudorfreight.com/shipping/africa/ghana/' },
      { name: 'ShipCarsUK air freight to Ghana', url: 'https://shipcarsuk.co.uk/air-freight/ghana' },
      { name: 'Cargo Naija, UK to Ghana', url: 'https://cargonaija.com/cargo-from-uk-to-ghana/' },
    ],
  },
  {
    // Lagos–Abuja and similar trips inside Nigeria.
    id: 'ng-intercity',
    from: ['NG'], to: ['NG'], kind: 'intercity', currency: 'NGN',
    cargo: { min: 1450, max: 8000, note: 'GIG parcel: about ₦6,000–8,000 for 1 kg, ₦14,500 for 10 kg' },
    suggest: { min: 1200, max: 3000 },
    sources: [
      { name: 'GIG Logistics price list 2026', url: 'https://brands.ng/blog/gig-logistics-price-list-2026-what-it-really-costs-to-ship-in-nigeria/' },
      { name: 'GIG Logistics price list (Oct 2026)', url: 'https://nigerianprice.com/gig-logistics-price-list/' },
    ],
  },
  {
    // Within one Nigerian city. Riders price per delivery; converted here
    // assuming a typical 3 kg parcel.
    id: 'ng-local',
    from: ['NG'], to: ['NG'], kind: 'local', currency: 'NGN',
    cargo: { min: 1300, max: 3200, note: 'dispatch riders charge about ₦4,000–9,500 for a mainland–island delivery (per kg shown for a 3 kg parcel)' },
    suggest: { min: 1000, max: 2500 },
    perDeliveryNote: 'Most riders charge per delivery: ₦500–2,000 within an area, ₦4,000–9,500 across the city.',
    sources: [
      { name: 'Cost of hiring dispatch riders in Nigeria', url: 'https://viscorner.com/costs/cost-of-hiring-dispatch-riders-in-nigeria' },
      { name: 'TrustAm dispatch riders in Lagos 2026', url: 'https://www.trustamai.com/services/dispatch-rider-in-lagos' },
    ],
  },
];

const countryFromPlace = (place) => toCountryCode(String(place || '').split(',').pop()?.trim());

/** Finds the benchmark for a route, or null. Exact countries first, then groups. */
export function findBenchmark({ from, to, fromCountry, toCountry, kind }) {
  const a = toCountryCode(fromCountry) || countryFromPlace(from);
  const b = toCountryCode(toCountry) || countryFromPlace(to);
  if (!a || !b) return null;
  const sameCountry = a === b;
  const k = kind || (sameCountry ? 'intercity' : 'international');
  return BENCHMARKS.find((x) => x.verified === true && x.from.includes(a) && x.to.includes(b) && (!x.kind || x.kind === k)) || null;
}

const quantile = (sorted, q) => {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};

/** Rounds to a price people would actually type. */
export function friendlyRound(value, currency) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  const big = ['NGN', 'XOF', 'XAF', 'UGX', 'TZS', 'RWF', 'KES'].includes(currency);
  if (big || v >= 1000) return Math.round(v / 100) * 100;
  if (v >= 100) return Math.round(v / 5) * 5;
  if (v >= 20) return Math.round(v);
  return Math.round(v * 2) / 2;
}

/**
 * Pure: builds the suggestion from a benchmark already converted into the
 * traveller's currency, and Bago's live prices on the route (same currency).
 */
export function buildSuggestion({ benchmark, livePrices = [], currency }) {
  const prices = livePrices.filter((p) => Number.isFinite(p) && p > 0).sort((x, y) => x - y);
  const useLive = prices.length >= 3;
  const p25 = useLive ? quantile(prices, 0.25) : null;
  const p75 = useLive ? quantile(prices, 0.75) : null;

  if (!benchmark && !useLive) return null;

  let min;
  let max;
  let basis;
  if (benchmark && useLive) {
    // Equal weight to the market research and to what Bago travellers charge now.
    min = (benchmark.suggest.min + p25) / 2;
    max = (benchmark.suggest.max + p75) / 2;
    basis = 'research_and_bago';
  } else if (benchmark) {
    min = benchmark.suggest.min;
    max = benchmark.suggest.max;
    basis = 'research';
  } else {
    min = p25;
    max = p75;
    basis = 'bago';
  }
  // Apply an airline ceiling only when a verified route includes one.
  if (benchmark?.excessBaggagePerKg) {
    max = Math.min(max, benchmark.excessBaggagePerKg * 0.9);
    min = Math.min(min, max);
  }
  return {
    suggestedMin: friendlyRound(min, currency),
    suggestedMax: friendlyRound(Math.max(min, max), currency),
    basis,
    live: useLive ? { trips: prices.length, low: friendlyRound(p25, currency), high: friendlyRound(p75, currency) } : null,
  };
}

/** Converts every money figure of a benchmark into another currency. */
export async function convertBenchmark(benchmark, currency, convert) {
  if (!benchmark) return null;
  if (benchmark.currency === currency) return benchmark;
  const c = async (v) => (v == null ? null : Number(await convert(v, benchmark.currency, currency)));
  return {
    ...benchmark,
    currency,
    originalCurrency: benchmark.currency,
    cargo: { ...benchmark.cargo, min: await c(benchmark.cargo.min), max: await c(benchmark.cargo.max) },
    suggest: { min: await c(benchmark.suggest.min), max: await c(benchmark.suggest.max) },
    excessBaggagePerKg: await c(benchmark.excessBaggagePerKg),
  };
}
