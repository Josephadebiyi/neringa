import test from 'node:test';
import assert from 'node:assert/strict';
import {routeKind,routeDistanceKm,needsTripProof,transportFitsRoute} from '../src/utils/tripRoutePolicy.js';
import {preparePaymentCheckout,completePaymentCheckout,CHECKOUT_STASH_KEY} from '../src/utils/paymentCheckout.js';
const storage=()=>{const data=new Map();return {getItem:k=>data.get(k)||null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};};
const checkout={packageId:'package',tripId:'trip',travelerId:'courier',currency:'NGN',amount:3600};
const madrid={countryCode:'ES',region:'Madrid',city:'Getafe',lat:40.3083,lng:-3.7327};
const alcobendas={...madrid,city:'Alcobendas',lat:40.5373,lng:-3.6372};
test('same-region route hides flight and domestic proof',()=>{
 assert.equal(routeKind(madrid,alcobendas),'local');
 assert.equal(transportFitsRoute({key:'flight',kinds:['local','intercity']},'local',routeDistanceKm(madrid,alcobendas)),false);
 assert.equal(needsTripProof('local','car'),false);
 assert.equal(needsTripProof('intercity','bus'),false);
 assert.equal(needsTripProof('intercity','airplane'),true);
 assert.equal(needsTripProof('international','car'),true);
});
test('different regions and countries remain distinct',()=>{
 assert.equal(routeKind(madrid,{...alcobendas,region:'Catalonia'}),'intercity');
 assert.equal(routeKind(madrid,{...alcobendas,countryCode:'GB'}),'international');
 assert.equal(transportFitsRoute({key:'flight',kinds:['intercity']},'intercity',null),false);
});
test('credits plus wallet only do not need a Stripe configuration request',async()=>{
 const store=storage();let requested;
 const api={get:()=>{throw Error('Unexpected processor configuration');},post:async(path,body)=>{requested={path,body};return {data:{success:true,fullyFunded:true,reference:'balance-ref',funding:{credit:300,wallet:3300,charge:0}}};}};
 const result=await preparePaymentCheckout({...checkout,currency:'EUR',useCredits:true,useWallet:true,balanceCoversAll:true},api,store);
 assert.equal(result.provider,'bago_wallet');assert.equal(requested.body.useCredits,true);assert.equal(result.chargedAmount,0);
 let booking;
 await completePaymentCheckout('bago_wallet','balance-ref',{post:async(path,body)=>{booking=body;return {data:{success:true,request:{id:'request'}}};}},store);
 assert.equal(booking.paymentProvider,'bago_wallet');assert.equal(booking.amount,3600);assert.equal(store.getItem(CHECKOUT_STASH_KEY),null);
});
test('mixed funding verifies processor net charge while booking the gross total',async()=>{
 const store=storage();const calls=[];
 const api={get:async()=>({data:{success:true,reference:'provider-ref',amount:2300,currency:'NGN'}}),post:async(path,body)=>{
  calls.push({path,body});
  return path.includes('initialize')?{data:{success:true,authorizationUrl:'https://checkout.flutterwave.com/test',reference:'provider-ref',amount:2300,funding:{credit:300,wallet:1000,charge:2300}}}:{data:{success:true,request:{id:'request'}}};
 }};
 await preparePaymentCheckout({...checkout,useCredits:true,useWallet:true},api,store);
 await completePaymentCheckout('flutterwave','12345',api,store);
 assert.equal(calls[0].body.useWallet,true);assert.equal(calls[1].body.amount,3600);
});
test('mismatched processor charge never creates a booking',async()=>{
 const store=storage();let booked=false;
 store.setItem(CHECKOUT_STASH_KEY,JSON.stringify({...checkout,provider:'flutterwave',reference:'expected',chargedAmount:2300}));
 await assert.rejects(completePaymentCheckout('flutterwave','123',{get:async()=>({data:{success:true,reference:'expected',amount:3600,currency:'NGN'}}),post:async()=>{booked=true;}},store));
 assert.equal(booked,false);assert.ok(store.getItem(CHECKOUT_STASH_KEY));
});
test('balance reference mismatch cannot confirm another checkout',async()=>{
 const store=storage();store.setItem(CHECKOUT_STASH_KEY,JSON.stringify({...checkout,provider:'bago_wallet',reference:'expected'}));
 await assert.rejects(completePaymentCheckout('bago_wallet','other',{},store),/reference/);
});
