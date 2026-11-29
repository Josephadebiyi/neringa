import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({query:vi.fn()}));
vi.mock('../lib/postgres/db.js',()=>({withTransaction:async(fn)=>fn({query:m.query})}));
import { submitShipmentReview, validateReview } from '../services/shipmentReviews.js';
beforeEach(()=>vi.clearAllMocks());
it('rejects invalid stars and oversized/non-text reviews',()=>{
  for (const rating of [null,NaN,Infinity,'bad','',0,6,true,{}]) expect(()=>validateReview(rating,'')).toThrow('Rating');
  expect(()=>validateReview(5,'x'.repeat(2001))).toThrow('2,000');
  expect(()=>validateReview(5,{})).toThrow('text');
});
it('rejects outsiders and incomplete shipments',async()=>{
  m.query.mockResolvedValue({rows:[{sender_id:'s',traveler_id:'t',status:'completed'}]});
  await expect(submitShipmentReview({requestId:'r',userId:'other',rating:5})).rejects.toMatchObject({statusCode:403});
  m.query.mockResolvedValue({rows:[{sender_id:'s',traveler_id:'t',status:'intransit'}]});
  await expect(submitShipmentReview({requestId:'r',userId:'s',rating:5})).rejects.toMatchObject({statusCode:409});
});
it('supports sender reviews and updates traveler trip ratings in the same transaction',async()=>{
  m.query.mockResolvedValueOnce({rows:[{sender_id:'s',traveler_id:'t',trip_id:'trip',status:'completed'}]})
    .mockResolvedValueOnce({rows:[{id:'review'}]}).mockResolvedValue({rows:[]});
  expect(await submitShipmentReview({requestId:'r',userId:'s',rating:4,comment:'Good'})).toEqual({id:'review',alreadySubmitted:false});
  expect(m.query.mock.calls[1][1]).toEqual(['r','s','t','sender',4,'Good']);
  expect(m.query.mock.calls[2][0]).toContain('public.trip_reviews');
});
it('supports carrier reviews without treating them as ratings of the carrier',async()=>{
  m.query.mockResolvedValueOnce({rows:[{sender_id:'s',traveler_id:'t',status:'completed'}]}).mockResolvedValueOnce({rows:[{id:'review'}]});
  await submitShipmentReview({requestId:'r',userId:'t',rating:5});
  expect(m.query.mock.calls[1][1]).toEqual(['r','t','s','traveler',5,null]);
  expect(m.query).toHaveBeenCalledTimes(2);
});
it('duplicate submission never creates a second rating',async()=>{
  m.query.mockResolvedValueOnce({rows:[{sender_id:'s',traveler_id:'t',status:'completed'}]}).mockResolvedValueOnce({rows:[]});
  expect(await submitShipmentReview({requestId:'r',userId:'s',rating:5})).toEqual({alreadySubmitted:true});
  expect(m.query).toHaveBeenCalledTimes(2);
  expect(m.query.mock.calls[1][0]).toContain('ON CONFLICT(request_id,reviewer_id) DO NOTHING');
});
