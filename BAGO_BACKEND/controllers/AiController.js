import { BENCHMARKS_CHECKED_AT, buildSuggestion, convertBenchmark, findBenchmark, friendlyRound } from '../services/priceBenchmarks.js';
import { convertCurrency } from '../services/currencyConverter.js';
import { query, queryOne } from '../lib/postgres/db.js';
import { askClaude, isAiEnabled } from '../services/aiService.js';

// ── Feature 2: Smart Package Compliance Check ─────────────────────────────────
// POST /api/bago/ai/compliance-check
// Body: { category, weight, fromLocation, toLocation }
export async function complianceCheck(req, res) {
  if (!isAiEnabled()) {
    return res.json({ success: true, riskLevel: 'low', notes: '', requiredDocs: [] });
  }
  try {
    const { category = '', weight = 0, fromLocation = '', toLocation = '' } = req.body;

    const prompt = `You are a customs and international shipping compliance expert.

A package is being sent via a peer-to-peer traveler delivery service.

Package details:
- Type/Category: ${category || 'unspecified'}
- Weight: ${weight}kg
- From: ${fromLocation}
- To: ${toLocation}

Assess the customs and legal risk of carrying this package across borders.

Respond ONLY with a valid JSON object — no markdown, no explanation outside the JSON:
{
  "riskLevel": "low" | "medium" | "high",
  "notes": "one or two plain-English sentences about customs considerations",
  "requiredDocs": ["list", "of", "required", "documents"]
}

- "low": standard goods, no special requirements
- "medium": may need customs declaration or certificate (food, electronics over threshold, cosmetics)
- "high": restricted/prohibited items, strict documentation required (lithium batteries, medication, plants, currency)

Keep notes concise and actionable.`;

    const raw = await askClaude({
      system: 'You are a shipping compliance assistant. Always respond with valid JSON only.',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 400,
    });

    let parsed;
    try {
      // Strip any accidental markdown fences
      const clean = raw.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(clean);
    } catch {
      parsed = { riskLevel: 'low', notes: '', requiredDocs: [] };
    }

    return res.json({
      success: true,
      riskLevel: parsed.riskLevel ?? 'low',
      notes: parsed.notes ?? '',
      requiredDocs: Array.isArray(parsed.requiredDocs) ? parsed.requiredDocs : [],
    });
  } catch (err) {
    console.error('complianceCheck error:', err.message);
    // Never block checkout — graceful fallback
    return res.json({ success: true, riskLevel: 'low', notes: '', requiredDocs: [] });
  }
}

// ── Feature 3: Traveler Price Recommendation ──────────────────────────────────
// GET /api/bago/ai/price-recommendation?from=&to=&currency=&rating=
export async function priceRecommendation(req, res) {
  // Suggestions come from researched market rates (services/priceBenchmarks.js)
  // and Bago's own live prices on the route, never from a model's guess.
  const empty = { success: true, suggestedMin: null, suggestedMax: null, reasoning: '' };
  try {
    const { from = '', to = '', currency: rawCurrency = 'USD', kind = '' } = req.query;
    const currency = String(rawCurrency).toUpperCase();
    const fromCity = String(from).split(',')[0].trim();
    const toCity = String(to).split(',')[0].trim();

    let livePrices = [];
    try {
      const similar = await query(
        `SELECT price_per_kg FROM public.trips
         WHERE from_location ILIKE $1 AND to_location ILIKE $2 AND currency = $3
           AND status::text IN ('active', 'verified', 'approved', 'live')
           AND departure_date >= NOW() - INTERVAL '30 days'
         ORDER BY created_at DESC LIMIT 50`,
        [`%${fromCity}%`, `%${toCity}%`, currency],
      );
      livePrices = similar.rows.map((r) => parseFloat(r.price_per_kg)).filter((n) => Number.isFinite(n) && n > 0);
    } catch (_) {
      // live prices are optional
    }

    const sameCity = fromCity && fromCity.toLowerCase() === toCity.toLowerCase();
    const raw = findBenchmark({ from, to, kind: kind || (sameCity ? 'local' : undefined) });
    const benchmark = await convertBenchmark(raw, currency, convertCurrency).catch(() => null);
    const suggestion = buildSuggestion({ benchmark, livePrices, currency });
    if (!suggestion) return res.json({ ...empty, basis: 'none', currency });

    const fmt = (v) => `${currency} ${friendlyRound(v, currency).toLocaleString('en-US')}`;
    const parts = [];
    if (benchmark) {
      parts.push(`Published cargo references are about ${fmt(benchmark.cargo.min)}–${fmt(benchmark.cargo.max)} per kg (${benchmark.cargo.note}).`);
      if (benchmark.excessBaggagePerKg) parts.push(`Airline extra baggage costs about ${fmt(benchmark.excessBaggagePerKg)} per kg.`);
    }
    if (suggestion.live) parts.push(`${suggestion.live.trips} Bago travellers on this route charge ${fmt(suggestion.live.low)}–${fmt(suggestion.live.high)}.`);

    return res.json({
      success: true,
      suggestedMin: suggestion.suggestedMin,
      suggestedMax: suggestion.suggestedMax,
      reasoning: parts.join(' '),
      currency,
      basis: suggestion.basis,
      advisory: 'Indicative traveller suggestion, not a carrier quote. Handling, minimum weight, volumetric weight and customs may differ. Set your own price.',
      market: benchmark ? {
        cargoMin: friendlyRound(benchmark.cargo.min, currency),
        cargoMax: friendlyRound(benchmark.cargo.max, currency),
        excessBaggagePerKg: benchmark.excessBaggagePerKg ? friendlyRound(benchmark.excessBaggagePerKg, currency) : null,
        perDeliveryNote: raw?.perDeliveryNote || null,
        checkedAt: BENCHMARKS_CHECKED_AT,
        sources: raw?.sources || [],
      } : null,
      live: suggestion.live,
    });
  } catch (err) {
    console.error('priceRecommendation error:', err.message);
    return res.json(empty);
  }
}

// ── Feature 5: Smart Traveler Match Score ─────────────────────────────────────
// POST /api/bago/ai/match-scores
// Body: { weight, category, from, to, tripIds: string[] }
export async function matchScores(req, res) {
  if (!isAiEnabled()) {
    return res.json({ success: true, scores: [] });
  }
  try {
    const { weight = 0, category = '', from = '', to = '', tripIds = [] } = req.body;

    if (!Array.isArray(tripIds) || tripIds.length === 0) {
      return res.json({ success: true, scores: [] });
    }

    // Look up trip details from DB
    const placeholders = tripIds.map((_, i) => `$${i + 1}`).join(', ');
    const tripsResult = await query(
      `SELECT
         t.id,
         t.from_location,
         t.to_location,
         t.available_kg,
         t.price_per_kg,
         t.currency,
         t.travel_means,
         t.departure_date,
         COALESCE(
           (SELECT AVG(r.rating)::numeric(3,1) FROM public.reviews r WHERE r.trip_id = t.id),
           0
         ) AS avg_rating,
         COUNT(DISTINCT sr.id) AS completed_trips
       FROM public.trips t
       LEFT JOIN public.shipment_requests sr
         ON sr.trip_id = t.id AND sr.status = 'completed'
       WHERE t.id = ANY($1::uuid[])
       GROUP BY t.id`,
      [tripIds],
    ).catch(() => ({ rows: [] }));

    if (tripsResult.rows.length === 0) {
      return res.json({ success: true, scores: [] });
    }

    const tripsJson = tripsResult.rows
      .map(
        (t, i) =>
          `${i + 1}. ID: ${t.id} | Route: ${t.from_location} → ${t.to_location} | ` +
          `Available: ${t.available_kg}kg | Price: ${t.currency} ${t.price_per_kg}/kg | ` +
          `Rating: ${t.avg_rating}/5 | Completed trips: ${t.completed_trips} | ` +
          `Travel: ${t.travel_means} | Departs: ${t.departure_date?.toString().slice(0, 10) ?? 'TBD'}`,
      )
      .join('\n');

    const prompt = `You are a shipment matching expert for a peer-to-peer delivery platform.

Sender's package:
- Weight needed: ${weight}kg
- Category: ${category || 'general goods'}
- Pickup: ${from}
- Delivery: ${to}

Available travelers:
${tripsJson}

Score each traveler 0-100 for how well they match the sender's needs. Consider:
- Route alignment (does from/to match?)
- Capacity (can they carry the weight?)
- Traveler credibility (rating + completed trips)
- Departure timing

Assign ONE badge per traveler:
- "Top Match" — score 80+, great all-round fit
- "Good Fit" — score 50-79, acceptable option
- "Available" — score below 50, limited match

Respond ONLY with valid JSON — no markdown:
{
  "scores": [
    { "tripId": "<uuid>", "score": <0-100>, "badge": "Top Match"|"Good Fit"|"Available" }
  ]
}`;

    const raw = await askClaude({
      system: 'You are a shipment matching assistant. Always respond with valid JSON only.',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 600,
    });

    let parsed;
    try {
      const clean = raw.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(clean);
    } catch {
      parsed = { scores: [] };
    }

    const scores = Array.isArray(parsed.scores)
      ? parsed.scores.filter((s) => s.tripId && typeof s.score === 'number')
      : [];

    return res.json({ success: true, scores });
  } catch (err) {
    console.error('matchScores error:', err.message);
    return res.json({ success: true, scores: [] });
  }
}
