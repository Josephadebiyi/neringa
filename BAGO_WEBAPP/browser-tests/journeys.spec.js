import {test,expect} from '@playwright/test';
const tripId='11111111-1111-4111-8111-111111111111';
const user={id:'22222222-2222-4222-8222-222222222222',firstName:'QA',lastName:'Euro',email:'qa@example.test',country:'Spain',preferredCurrency:'EUR',walletCurrency:'EUR',kycStatus:'approved',phoneVerified:true,acceptedTerms:true,accountType:'individual',role:'sender'};
const trip={id:tripId,userId:'33333333-3333-4333-8333-333333333333',travelerId:'33333333-3333-4333-8333-333333333333',fromLocation:'Getafe, Spain',fromCity:'Getafe',fromCountry:'Spain',toLocation:'Alcobendas, Spain',toCity:'Alcobendas',toCountry:'Spain',departureDate:'2026-12-15T10:00:00Z',availableKg:50,totalKg:50,pricePerKg:10,currency:'EUR',travelMeans:'car',status:'active'};
const places={Getafe:{primary:'Getafe',city:'Getafe',region:'Madrid',country:'Spain',countryCode:'ES',lat:40.3083,lng:-3.7327},Alcobendas:{primary:'Alcobendas',city:'Alcobendas',region:'Madrid',country:'Spain',countryCode:'ES',lat:40.5373,lng:-3.6372},Lagos:{primary:'Lagos',city:'Lagos',region:'Lagos',country:'Nigeria',countryCode:'NG',lat:6.45,lng:3.4},Abuja:{primary:'Abuja',city:'Abuja',region:'FCT',country:'Nigeria',countryCode:'NG',lat:9.08,lng:7.4},London:{primary:'London',city:'London',region:'England',country:'United Kingdom',countryCode:'GB',lat:51.5,lng:-0.12}};
const transports=[{key:'car',label:'Car',kinds:['local','intercity','international'],maxKg:200},{key:'flight',label:'Airplane',kinds:['intercity','international'],maxKg:46},{key:'bus',label:'Bus',kinds:['intercity','international'],maxKg:30}];
async function setup(page,{guest=false,kyc='approved'}={}){
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(['http://127.0.0.1:4175','http://127.0.0.1:4176'].includes(url.origin)&&!url.pathname.startsWith('/api/'))return route.continue();
  if(!url.pathname.startsWith('/api/'))return route.abort();
  const path=url.pathname;let data={success:true,data:[],trips:[],requests:[],conversations:[],transactions:[]};
  if(path==='/api/bago/getuser')data=guest?{success:false}:{success:true,user:{...user,kycStatus:kyc}};
  if(path==='/api/bago/kyc/status')data={success:true,kycStatus:kyc,phoneVerified:true};
  if(path==='/api/bago/v2/trip-rules')data={success:true,data:{localTripsEnabled:true,transports}};
  if(path.startsWith('/api/trips/public/'))data={success:true,trip};
  if(path==='/api/currency/rates')data={success:true,baseCurrency:'USD',rates:{USD:1,EUR:0.9,NGN:1500},timestamp:'2026-11-30T08:00:00Z'};
  if(path.includes('/api/bago/v2/tracking/'))data={success:true,data:{requestId:'request',statusLabel:'In transit',live:true,pickup:{lat:40.3,lng:-3.7},dropoff:{lat:40.5,lng:-3.6},current:{lat:40.4,lng:-3.65,at:new Date().toISOString()},path:[{lat:40.3,lng:-3.7},{lat:40.4,lng:-3.65}],etaMinutes:5,traveler:{firstName:'QA Courier'}}};
  if(path==='/api/bago/recentOrder')data={success:true,data:[{id:'44444444-4444-4444-8444-444444444444',role:'sender',status:'completed',trackingNumber:'BAGO-QA',trip,package:{id:'package',description:'QA parcel',packageWeight:1},fromLocation:'Getafe',toLocation:'Alcobendas',sender:user}]};
  if(path==='/api/bago/referral')data={success:true,data:{code:'QAEURO123'}};
  if(path==='/api/bago/v2/rewards/referrals')data={success:true,data:{enabled:false,totals:{currency:'EUR',paidCash:0,pendingCash:0},people:[]}};
  if(path.includes('/places/autocomplete')){
   const q=url.searchParams.get('input');const values=Object.entries(places).filter(([name])=>q?.toLowerCase().includes(name.toLowerCase())).map(([name,p])=>({...p,placeId:name,description:`${p.primary}, ${p.region}, ${p.country}`,secondary:`${p.region}, ${p.country}`}));data={success:true,data:{suggestions:values}};
  }
  if(path.includes('/places/details')){const name=url.searchParams.get('placeId');const p=places[name];data={success:true,data:{...p,placeId:name,formatted:`${p.primary}, ${p.region}, ${p.country}`}};}
  if(path==='/api/checkout/shipment-preview')data={success:true,preview:{totalAmount:12,platformFee:2,bagoNetRevenue:2,shippingAmount:10,convertedTravelerPayout:10,travelerPayout:10,insuranceAmount:0,travelerId:trip.travelerId,senderCurrency:'EUR'}};
  if(path==='/api/bago/v2/checkout/funding-options'){
   const body=route.request().postDataJSON();const credit=body.useCredits?1:0,wallet=body.useWallet?12-credit:0;
   data={success:true,data:{currency:'EUR',total:12,credit,wallet,charge:12-credit-wallet,creditDetails:{balance:4,maxUsable:1},walletDetails:{balance:20,usable:20}}};
  }
  if(path==='/api/payments/flutterwave/initialize')data={success:true,fullyFunded:true,reference:'balance-ref',funding:{credit:1,wallet:11,charge:0}};
  return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
 });return errors;
}
async function selectPlace(page,label,name){await page.getByRole('combobox',{name:label}).fill(name);await page.getByRole('option').filter({hasText:name}).first().click();}
test('local route hides proof and airplane; domestic flight requires proof',async({page})=>{
 const errors=await setup(page);await page.goto('/post-trip');
 await selectPlace(page,/Origin|Leaving|From/i,'Getafe');await selectPlace(page,/Destination|Going|To/i,'Alcobendas');
 await expect(page.getByRole('button',{name:'Airplane',exact:true})).toHaveCount(0);
 await expect(page.getByText('Travel Document',{exact:false})).toHaveCount(0);
 await selectPlace(page,/Origin|Leaving|From/i,'Lagos');await selectPlace(page,/Destination|Going|To/i,'Abuja');
 await expect(page.getByText('Travel Document',{exact:false})).toHaveCount(0);
 await page.getByRole('button',{name:'Airplane',exact:true}).click();
 await expect(page.getByText('Travel Document',{exact:false})).toBeVisible();expect(errors).toEqual([]);
});
test('shared trip opens booking and survives a browser refresh',async({page})=>{
 const errors=await setup(page);await page.goto(`/trip/${tripId}`);
 await page.getByRole('button',{name:'Send a Package on This Trip'}).click();await expect(page).toHaveURL(/send-package\?trip=/);
 await page.reload();await expect(page.getByText('Request Shipment',{exact:true})).toBeVisible();await expect(page.getByText(/Getafe/).first()).toBeVisible();expect(errors).toEqual([]);
});
test('EUR rewards explain the current rules using converted amounts',async({page})=>{
 const errors=await setup(page);await page.goto('/dashboard?tab=referral');
 await expect(page.getByText('How Bago Rewards work')).toBeVisible();await expect(page.getByText('EUR 1.20',{exact:true})).toBeVisible();
 await expect(page.getByText('EUR 0.60',{exact:true})).toBeVisible();await expect(page.getByText('EUR 0.30',{exact:true})).toBeVisible();expect(errors).toEqual([]);
});
test('credits and wallet can cover checkout without a processor page',async({page})=>{
 const errors=await setup(page);await page.goto(`/checkout/payment?packageId=package&tripId=${tripId}&travelerId=${trip.travelerId}&amount=12&currency=EUR`);
 await page.getByRole('checkbox',{name:/Shipping credits/}).check();await page.getByRole('checkbox',{name:/Cash wallet/}).check();
 await expect(page.getByText(/Remaining: EUR 0.00/)).toBeVisible();await page.getByRole('button',{name:'Continue to payment',exact:true}).click();
 await expect(page.getByRole('button',{name:'Confirm shipment with Bago balance'})).toBeVisible();expect(errors).toEqual([]);
});
test('app association files are included and served as JSON locally',async({request})=>{
 const res=await request.get('/.well-known/apple-app-site-association');expect(res.ok()).toBeTruthy();
 const data=await res.json();expect(data.applinks.details[0].appID).toBe('WU4PWW3SGT.com.deracali.boltexponativewind');
});

test('guest shared-trip booking preserves the selected trip through signup',async({page})=>{
 const errors=await setup(page,{guest:true});await page.goto(`/trip/${tripId}`);
 await page.getByRole('button',{name:'Send a Package on This Trip'}).click();
 await expect(page).toHaveURL(/signup/);
 const saved=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('bago_pending_trip')));
 expect(saved.id).toBe(tripId);expect(errors).toEqual([]);
});

test('vehicles accept custom makes and models with an illustration',async({page})=>{
 const errors=await setup(page);await page.goto('/dashboard?tab=vehicles');
 await page.getByLabel('Make',{exact:true}).fill('Custom make');await page.getByLabel('Model',{exact:true}).fill('Custom model');
 await expect(page.getByRole('img',{name:'Illustrative vehicle preview'})).toBeVisible();expect(errors).toEqual([]);
});
test('signed-in live tracking shows actual received positions',async({page})=>{
 const errors=await setup(page);await page.goto('/live-tracking/44444444-4444-4444-8444-444444444444');
 await expect(page.getByText('Live location',{exact:true})).toBeVisible();await expect(page.getByText('QA Courier')).toBeVisible();expect(errors).toEqual([]);
});
test('guest tracking prompts sign-in without requesting private positions',async({page})=>{
 const errors=await setup(page,{guest:true});const tracking=[];page.on('request',r=>{if(r.url().includes('/api/bago/v2/tracking/'))tracking.push(r.url());});
 await page.goto('/live-tracking/44444444-4444-4444-8444-444444444444');await expect(page.getByRole('link',{name:'Sign in to view your delivery'})).toBeVisible();expect(tracking).toEqual([]);expect(errors).toEqual([]);
});
test('completed shipment can submit one review and shows confirmation',async({page})=>{
 const errors=await setup(page);await page.goto('/dashboard?tab=shipments');
 await page.getByRole('button',{name:'Review delivery'}).first().click();await page.getByLabel('Your feedback').fill('The delivery went well.');
 await page.getByRole('button',{name:'Submit review'}).click();await expect(page.getByText('Your review has been recorded.')).toBeVisible();expect(errors).toEqual([]);
});

test('unverified direct checkout cannot initialize a processor or hold balances',async({page})=>{
 const errors=await setup(page,{kyc:'pending'});const writes=[];page.on('request',r=>{if(r.url().includes('/api/payments/')||r.url().includes('/checkout/funding-options'))writes.push(r.url());});
 await page.goto(`/checkout/payment?packageId=package&tripId=${tripId}&travelerId=${trip.travelerId}&amount=12&currency=EUR`);
 await expect(page.getByRole('heading',{name:'Identity verification required'})).toBeVisible();expect(writes).toEqual([]);expect(errors).toEqual([]);
});
test('mobile web trip form fits the viewport',async({page})=>{
 await page.setViewportSize({width:390,height:844});const errors=await setup(page);await page.goto('/post-trip');
 await selectPlace(page,/Origin|Leaving|From/i,'Getafe');await selectPlace(page,/Destination|Going|To/i,'Alcobendas');
 const fits=await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1);expect(fits).toBeTruthy();expect(errors).toEqual([]);
});

test('profile resumes the saved delivery after account verification',async({page})=>{
 const errors=await setup(page);await page.addInitScript(value=>sessionStorage.setItem('bago_pending_trip',JSON.stringify(value)),trip);
 await page.goto('/dashboard?tab=settings');await page.getByRole('button',{name:'Continue your saved delivery →'}).click();
 await expect(page).toHaveURL(/send-package\?trip=/);await expect(page.getByText('Request Shipment',{exact:true})).toBeVisible();expect(errors).toEqual([]);
});
