import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const feature = (name, type, city = 'Lagos') => ({ type: 'Feature', properties: { name, type, city, state: 'Lagos', countrycode: 'NG', osm_key: 'place', osm_value: type }, geometry: { type: 'Point', coordinates: [3.4723, 6.4474] } });
let service, fetchMock;
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('ADDRESS_SEARCH_PROVIDER', 'photon');
  vi.stubEnv('PHOTON_BASE_URL', 'https://photon.example/');
  vi.stubEnv('ADDRESS_SEARCH_DAILY_CAP', '1000');
  vi.stubEnv('JWT_SECRET', 'unit-test-only');
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ features: [feature('Lagos State', 'state', ''), feature('Lagos', 'city'), feature('Lekki', 'suburb')] }) }));
  vi.stubGlobal('fetch', fetchMock);
  service = await import('../services/placesProxy.js');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('key-free Photon search', () => {
  it('keeps states, cities and local areas distinct, with ISO country codes', async () => {
    const view = await service.autocomplete({ input: 'Lagos' });
    expect(view.provider).toBe('photon');
    expect(view.suggestions.map((p) => p.placeType)).toEqual(['state', 'city', 'suburb']);
    expect(view.suggestions[2]).toMatchObject({ primary: 'Lekki', city: 'Lagos', countryCode: 'NG', lat: 6.4474, lng: 3.4723 });
    const url = fetchMock.mock.calls[0][0];
    expect(url.pathname).toBe('/api/');
    expect(url.searchParams.has('apiKey')).toBe(false);
    expect(url.searchParams.has('countrycode')).toBe(false);
  });
  it('prioritizes towns and neighbourhoods, preserves context and removes duplicate pins', async () => {
    const town = feature('Epe', 'town');
    const neighbourhood = feature('Ikate', 'neighbourhood');
    neighbourhood.properties.suburb = 'Lekki';
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ features: [feature('Epe Station', 'railway'), town, neighbourhood, town, feature('Epe', 'district')] }) });
    const view = await service.autocomplete({ input: 'Epe Lagos' });
    expect(view.suggestions.map((p) => p.placeType)).toEqual(['town', 'neighbourhood', 'district', 'railway']);
    expect(view.suggestions[1].secondary).toContain('Lekki');
    expect(view.suggestions[1].secondary).toContain('Lagos');
    expect(view.suggestions[1].countryCode).toBe('NG');
    expect(fetchMock.mock.calls[0][0].searchParams.get('limit')).toBe('20');
  });
  it('resolves the exact selection without an extra provider call', async () => {
    const view = await service.autocomplete({ input: 'Lagos' });
    const place = await service.placeDetails({ placeId: view.suggestions[2].placeId });
    expect(place.primary).toBe('Lekki');
    expect(place.countryCode).toBe('NG');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects forged place tokens', async () => {
    const view = await service.autocomplete({ input: 'Lagos' });
    await expect(service.placeDetails({ placeId: `${view.suggestions[0].placeId}bad` })).rejects.toMatchObject({ statusCode: 400 });
  });
  it('coalesces concurrent identical searches and serves cached results', async () => {
    await Promise.all([service.autocomplete({ input: 'Lagos' }), service.autocomplete({ input: 'Lagos' })]);
    await service.autocomplete({ input: 'Lagos' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('falls back from failed paid lookup and resolves the signed fallback result', async()=>{
    vi.stubEnv('ADDRESS_SEARCH_PROVIDER','geoapify');
    vi.stubEnv('GEOAPIFY_API_KEY','fake-test-key');
    fetchMock.mockResolvedValueOnce({ok:false,status:403});
    const result=await service.autocomplete({input:'Lagos'});
    expect(result.provider).toBe('photon');
    expect((await service.placeDetails({placeId:result.suggestions[0].placeId})).countryCode).toBe('NG');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('does not bypass provider rate limits by switching to the public provider',async()=>{
    vi.stubEnv('ADDRESS_SEARCH_PROVIDER','geoapify');vi.stubEnv('GEOAPIFY_API_KEY','fake-test-key');
    fetchMock.mockResolvedValueOnce({ok:false,status:429});
    await expect(service.autocomplete({input:'Lagos'})).rejects.toMatchObject({statusCode:429});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('enforces the daily ceiling before requesting public services', async () => {
    vi.stubEnv('ADDRESS_SEARCH_DAILY_CAP', '0');
    await expect(service.autocomplete({ input: 'Lagos' })).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
