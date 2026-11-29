import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/postgres/db.js', () => ({ query: vi.fn(), queryOne: vi.fn(), withTransaction: vi.fn() }));

const {
  BENCHMARKS, buildSuggestion, convertBenchmark, findBenchmark, friendlyRound,
} = await import('../services/priceBenchmarks.js');

describe('researched price benchmarks', () => {
  it('every entry has sources, a cargo range and a sensible suggested range', () => {
    for (const b of BENCHMARKS) {
      expect(b.sources.length).toBeGreaterThan(0);
      for (const s of b.sources) expect(s.url).toMatch(/^https:\/\//);
      expect(b.cargo.min).toBeLessThanOrEqual(b.cargo.max);
      expect(b.suggest.min).toBeLessThan(b.suggest.max);
      if (b.excessBaggagePerKg) expect(b.suggest.max).toBeLessThanOrEqual(b.excessBaggagePerKg);
    }
  });

  it('matches routes the way the app sends them', () => {
    expect(findBenchmark({ from: 'Heathrow Airport, London, United Kingdom', to: 'Lagos, Nigeria' }).id).toBe('gb-ng');
    expect(findBenchmark({ from: 'Lagos, Nigeria', to: 'London, UK' }).id).toBe('ng-gb');
    expect(findBenchmark({ from: 'Madrid, Spain', to: 'Abuja, Nigeria' })).toBe(null);
    expect(findBenchmark({ from: 'Lagos, Nigeria', to: 'Abuja, Nigeria' })).toBe(null);
    expect(findBenchmark({ from: 'Lagos, Nigeria', to: 'Lagos, Nigeria', kind: 'local' })).toBe(null);
    expect(findBenchmark({ from: 'Tokyo, Japan', to: 'Lagos, Nigeria' })).toBe(null);
  });

  it('London to Lagos: between cargo (£5.50–6) and excess baggage (£15)', () => {
    const s = buildSuggestion({ benchmark: findBenchmark({ from: 'London, United Kingdom', to: 'Lagos, Nigeria' }), currency: 'GBP' });
    expect(s).toMatchObject({ suggestedMin: 6, suggestedMax: 10, basis: 'research' });
  });

  it('blends in Bago prices once there are at least three trips', () => {
    const benchmark = findBenchmark({ from: 'London, United Kingdom', to: 'Lagos, Nigeria' });
    expect(buildSuggestion({ benchmark, livePrices: [8, 9], currency: 'GBP' }).basis).toBe('research');
    const s = buildSuggestion({ benchmark, livePrices: [8, 9, 10, 12], currency: 'GBP' });
    expect(s.basis).toBe('research_and_bago');
    expect(s.live.trips).toBe(4);
    expect(s.suggestedMin).toBeGreaterThan(6);
  });

  it('never suggests more than the airline charges for extra baggage', () => {
    const benchmark = { ...findBenchmark({ from: 'London, United Kingdom', to: 'Lagos, Nigeria' }), excessBaggagePerKg: 15 };
    const s = buildSuggestion({ benchmark, livePrices: [30, 40, 50], currency: 'GBP' });
    expect(s.suggestedMax).toBeLessThanOrEqual(13.5);
  });

  it('with no research and no Bago trips there is no suggestion (no guessing)', () => {
    expect(buildSuggestion({ benchmark: null, livePrices: [], currency: 'USD' })).toBe(null);
  });

  it('converts into the traveller’s currency and rounds to typeable prices', async () => {
    const benchmark = findBenchmark({ from: 'London, United Kingdom', to: 'Lagos, Nigeria' });
    const inNgn = await convertBenchmark(benchmark, 'NGN', async (v) => v * 2000);
    const s = buildSuggestion({ benchmark: inNgn, currency: 'NGN' });
    expect(s).toMatchObject({ suggestedMin: 12000, suggestedMax: 20000 });
    expect(friendlyRound(1234, 'NGN')).toBe(1200);
    expect(friendlyRound(7.26, 'GBP')).toBe(7.5);
    expect(friendlyRound(46.4, 'EUR')).toBe(46);
  });
});
