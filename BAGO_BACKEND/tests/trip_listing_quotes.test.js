import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({query: vi.fn(), build: vi.fn()}));
vi.mock('../lib/postgres/db.js', () => ({query: m.query}));
vi.mock('../controllers/CurrencyController.js', () => ({buildShipmentCheckoutPreview: m.build}));
import { attachListingQuotes } from '../services/tripListingQuotes.js';
const trip = () => ({id:'trip-1',userId:'owner',pricePerKg:10,currency:'EUR',fromLocation:'Lagos',fromCountry:'Nigeria',toCountry:'Spain'});
beforeEach(() => {vi.resetAllMocks();m.query.mockResolvedValue({rows:[]});m.build.mockResolvedValue({shippingAmount:11.5});});
it('cold search uses the checkout fee calculation and persists its final price', async () => {
 const t=trip();await attachListingQuotes([t],'EUR');
 expect(t.senderListingQuote).toEqual({currency:'EUR',amount:11.5});
 expect(m.build).toHaveBeenCalledWith(expect.objectContaining({weight:1,insurance:false,listingTrip:t}));
 expect(m.query).toHaveBeenCalledTimes(2);
});
it('warm search returns the stored price without recalculating it', async () => {
 const t=trip();const rate_key=JSON.stringify([10,'EUR','owner','Lagos','Nigeria','Spain',undefined]);
 m.query.mockResolvedValueOnce({rows:[{trip_id:t.id,rate_key,quote:{currency:'EUR',amount:11.5}}]});
 await attachListingQuotes([t],'EUR');expect(m.build).not.toHaveBeenCalled();expect(t.senderListingQuote.amount).toBe(11.5);
});
it('changed trip rate invalidates the stored quote', async () => {
 const t=trip();m.query.mockResolvedValueOnce({rows:[{trip_id:t.id,rate_key:'old-price',quote:{amount:9}}]});
 await attachListingQuotes([t],'EUR');expect(m.build).toHaveBeenCalledOnce();expect(t.senderListingQuote.amount).toBe(11.5);
});
