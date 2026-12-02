import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const place = {
  place_id: '51abcd1234567890', address_line1: 'Lekki Phase 1', address_line2: 'Lagos, Nigeria',
  formatted: 'Lekki Phase 1, Lagos, Nigeria', country_code: 'ng', country: 'Nigeria',
  city: 'Lagos', state: 'Lagos', lat: 6.4474, lon: 3.4723,
};
let service;
let fetchMock;
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('GEOAPIFY_API_KEY', 'test-server-secret');
  vi.stubEnv('ADDRESS_SEARCH_PROVIDER', 'geoapify');
  vi.stubEnv('ADDRESS_SEARCH_DAILY_CAP', '20');
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ results: [place] }) }));
  vi.stubGlobal('fetch', fetchMock);
  service = await import('../services/placesProxy.js');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Geoapify address provider', () => {
  it('searches worldwide without city/country restrictions and preserves local areas', async () => {
    const result = await service.autocomplete({ input: 'Lekki Phase' });
    expect(result.suggestions[0]).toMatchObject({ primary: 'Lekki Phase 1', countryCode: 'NG', country: 'Nigeria', lat: 6.4474, lng: 3.4723 });
    const url = fetchMock.mock.calls[0][0];
    expect(url.hostname).toBe('api.geoapify.com');
    expect(url.searchParams.get('text')).toBe('Lekki Phase');
    expect(url.searchParams.has('type')).toBe(false);
    expect(url.searchParams.has('filter')).toBe(false);
    expect(JSON.stringify(result)).not.toContain('test-server-secret');
  });
  it('does not invent a location bias from missing coordinates', async () => {
    await service.autocomplete({ input: 'Accra', lat: '', lng: null });
    expect(fetchMock.mock.calls[0][0].searchParams.has('bias')).toBe(false);
  });
  it('passes optional location bias in longitude,latitude order', async () => {
    await service.autocomplete({ input: 'Accra', lat: 5.6, lng: -0.18 });
    expect(fetchMock.mock.calls[0][0].searchParams.get('bias')).toBe('proximity:-0.18,5.6');
  });
  it('resolves selection into the existing API shape', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ features: [{ properties: place }] }) });
    const result = await service.placeDetails({ placeId: 'geoapify:51abcd1234567890' });
    expect(result).toMatchObject({ placeId: 'geoapify:51abcd1234567890', countryCode: 'NG', city: 'Lagos', lng: 3.4723 });
    expect(fetchMock.mock.calls[0][0].pathname).toBe('/v2/place-details');
  });
  it('rejects arbitrary ids without sending provider requests', async () => {
    await expect(service.placeDetails({ placeId: 'https://example.com/key' })).rejects.toMatchObject({ statusCode: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('uses Photon when a paid key is missing while still enforcing daily caps', async () => {
    vi.stubEnv('GEOAPIFY_API_KEY', '');
    vi.stubEnv('PHOTON_BASE_URL','https://photon.example/');
    const result=await service.autocomplete({input:'Madrid'});
    expect(result.provider).toBe('photon');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockClear();
    vi.stubEnv('GEOAPIFY_API_KEY', 'test');
    vi.stubEnv('ADDRESS_SEARCH_DAILY_CAP', '0');
    await expect(service.autocomplete({ input: 'Madrid' })).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('redacts network failures instead of exposing URLs with credentials', async () => {
    fetchMock.mockRejectedValue(new Error('https://api.geoapify.com/?apiKey=test-server-secret'));
    await expect(service.autocomplete({ input: 'Madrid' })).rejects.toThrow('temporarily unavailable');
  });
});
