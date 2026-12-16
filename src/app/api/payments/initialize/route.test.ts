import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks=vi.hoisted(()=>({getUser:vi.fn(),from:vi.fn(),insert:vi.fn(),fetch:vi.fn(),role:'business_owner',saveError:null as null|{message:string},privateOffer:null as null|{plan_id:string;monthly_price:number},activeLifetime:false,productCount:0,productCountError:false,planLimit:5000}));
vi.mock('@/lib/subscriptions/zainpay-checkout',async importOriginal=>({
 ...await importOriginal<typeof import('@/lib/subscriptions/zainpay-checkout')>(),
 paymentAdmin:()=>({auth:{getUser:mocks.getUser},from:mocks.from}),
}));
vi.mock('@/lib/zainpay-config',()=>({getZainpayConfig:()=>({mode:'live',publicKey:'server-key',baseUrl:'https://api.zainpay.ng',defaultZainbox:'server-box'})}));
import { GET, POST } from './route';
beforeEach(()=>{
 vi.clearAllMocks();mocks.role='business_owner';mocks.saveError=null;mocks.privateOffer=null;mocks.activeLifetime=false;mocks.productCount=0;mocks.productCountError=false;mocks.planLimit=5000;
 vi.stubEnv('NEXT_PUBLIC_APP_URL','https://trackasuwa.vercel.app');
 mocks.getUser.mockResolvedValue({data:{user:{id:'owner',email:'owner@example.com'}},error:null});
 mocks.insert.mockImplementation(async()=>({error:mocks.saveError}));
 mocks.from.mockImplementation(table=>table==='subscriptions'
  ? {select:()=>({eq:()=>({eq:()=>({eq:()=>({limit:()=>({maybeSingle:async()=>({error:null,data:mocks.activeLifetime?{id:'lifetime-sub'}:null})})})})})})}
  : table==='products'
  ? {select:()=>({eq:async()=>({count:mocks.productCountError?null:mocks.productCount,error:mocks.productCountError?{message:'unavailable'}:null})})}
  : ({
  insert:mocks.insert,
  select:()=>({eq:()=>({
    single:async()=>({error:null,data:table==='users'?{organization_id:'org-from-auth',role:mocks.role,phone:'08012345678'}:{id:'plan-from-db',name:'Business',price:20000,currency:'NGN',billing_cycle:'monthly',is_active:true,max_products:mocks.planLimit}}),
    eq:()=>({eq:()=>({maybeSingle:async()=>({error:null,data:mocks.privateOffer})})}),
  })}),
 }));
 mocks.fetch.mockResolvedValue(new Response(JSON.stringify({code:'00',data:'https://pay.zainpay.ng/checkout'})));
 vi.stubGlobal('fetch',mocks.fetch);
});
const request=(body:object,auth=true)=>new NextRequest('https://trackasuwa.vercel.app/api/payments/initialize',{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer session-token'}:{})},body:JSON.stringify(body)});
it('derives price, identity and destination on the server, ignoring tampering',async()=>{
 const response=await POST(request({planId:'requested-plan',billingCycle:'quarterly',amount:1,email:'attacker@example.com',zainboxCode:'attacker-box',txnRef:'chosen',organization_id:'other-org'}));
 expect(response.status).toBe(200);
 expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({amount_kobo:6000000,organization_id:'org-from-auth',user_id:'owner',plan_id:'plan-from-db',zainbox_code:'server-box',billing_cycle:'quarterly'}));
 const body=JSON.parse(mocks.fetch.mock.calls[0][1].body);
 expect(body).toMatchObject({amount:'60000',currency:'NGN',emailAddress:'owner@example.com',zainboxCode:'server-box'});
 expect(body).not.toHaveProperty('allowRecurringPayment');
 expect(body).not.toHaveProperty('paymentChannels');
 expect(body).not.toHaveProperty('currencyCode');
 expect(body.callBackUrl).toContain('/api/payments/verify?txnRef=TT-');
 expect(body).not.toHaveProperty('callbackUrl');
 expect(body.txnRef).not.toBe('chosen');
});
it('blocks a recurring checkout after lifetime activation even when the offer flag is off',async()=>{
 mocks.activeLifetime=true;
 const response=await POST(request({planId:'plan-from-db',billingCycle:'monthly'}));
 expect(response.status).toBe(409);
 expect(mocks.insert).not.toHaveBeenCalled();
 expect(mocks.fetch).not.toHaveBeenCalled();
});
it('prevents buying a product band below the merchant current count',async()=>{
 mocks.planLimit=200;
 mocks.productCount=201;
 const response=await POST(request({planId:'micro',billingCycle:'monthly'}));
 expect(response.status).toBe(422);
 expect((await response.json()).error).toContain('200 products');
 expect(mocks.insert).not.toHaveBeenCalled();
 expect(mocks.fetch).not.toHaveBeenCalled();
 mocks.productCount=200;
 expect((await POST(request({planId:'micro',billingCycle:'monthly'}))).status).toBe(200);
});
it('does not start a payment when product count cannot be checked',async()=>{
 mocks.productCountError=true;
 expect((await POST(request({planId:'micro',billingCycle:'monthly'}))).status).toBe(503);
 expect(mocks.insert).not.toHaveBeenCalled();
 expect(mocks.fetch).not.toHaveBeenCalled();
});
it('uses only the authenticated organization private offer price',async()=>{
 mocks.privateOffer={plan_id:'plan-from-db',monthly_price:45000};
 const response=await POST(request({planId:'plan-from-db',billingCycle:'quarterly',organization_id:'other-org',amount:1}));
 expect(response.status).toBe(200);
 expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({organization_id:'org-from-auth',amount_kobo:13500000}));
});
it('blocks the reserved private plan for a merchant without its offer before creating a Zainpay checkout',async()=>{
 const response=await POST(request({planId:'b6000000-0000-0000-0000-000000000006',billingCycle:'monthly'}));
 expect(response.status).toBe(400);
 expect(mocks.insert).not.toHaveBeenCalled();
 expect(mocks.fetch).not.toHaveBeenCalled();
});
it('does not apply a public-plan annual discount to a private agreement',async()=>{
 mocks.privateOffer={plan_id:'plan-from-db',monthly_price:45000};
 const response=await POST(request({planId:'plan-from-db',billingCycle:'yearly'}));
 expect(response.status).toBe(200);
 expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({amount_kobo:54000000}));
});
it('does not contact the provider if the durable checkout cannot be saved',async()=>{
 mocks.saveError={message:'database unavailable'};
 expect((await POST(request({planId:'p',billingCycle:'monthly'}))).status).toBe(503);
 expect(mocks.fetch).not.toHaveBeenCalled();
});
it('rejects unauthenticated users and non-owners',async()=>{
 expect((await POST(request({},false))).status).toBe(401);
 mocks.role='cashier';expect((await POST(request({planId:'p',billingCycle:'monthly'}))).status).toBe(403);
 expect(mocks.insert).not.toHaveBeenCalled();
});
it.each(['quarter','constructor','__proto__',''])('rejects invalid billing cycle %s',async cycle=>{
 expect((await POST(request({planId:'p',billingCycle:cycle}))).status).toBe(400);
 expect(mocks.fetch).not.toHaveBeenCalled();
});

it('requires a payment phone number before contacting the provider',async()=>{expect((await POST(request({planId:'p',billingCycle:'monthly',mobile:'bad'}))).status).toBe(400);expect(mocks.fetch).not.toHaveBeenCalled();});
it.each(['+2349014921243','2349014921243','9014921243','09014921243'])('sends Nigerian mobile %s in the local format expected by Zainpay',async mobile=>{
 const response=await POST(request({planId:'p',billingCycle:'monthly',mobile}));
 expect(response.status).toBe(200);
 expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({payer_mobile:'09014921243'}));
 expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({mobileNumber:'09014921243'});
});
it('keeps one-time checkout available when automatic renewal is not configured',async()=>{
 vi.stubEnv('SUBSCRIPTION_CARD_TOKEN_KEY','');
 const recurring=await POST(request({planId:'p',billingCycle:'monthly',autoRenew:true}));
 expect(recurring.status).toBe(422);
 expect((await recurring.json()).error).toContain('Untick automatic renewal');
 expect(mocks.fetch).not.toHaveBeenCalled();
 const oneTime=await POST(request({planId:'p',billingCycle:'monthly',autoRenew:false}));
 expect(oneTime.status).toBe(200);
 vi.unstubAllEnvs();
});
it('offers automatic renewal only when the live gateway and daily job are configured',async()=>{
 vi.stubEnv('SUBSCRIPTION_CARD_TOKEN_KEY','a'.repeat(64));
 vi.stubEnv('CRON_SECRET','');
 expect((await GET()).status).toBe(200);
 await expect((await GET()).json()).resolves.toMatchObject({automaticRenewalAvailable:false});
 expect((await POST(request({planId:'p',billingCycle:'monthly',autoRenew:true}))).status).toBe(422);
 vi.stubEnv('CRON_SECRET','scheduled-job-secret');
 await expect((await GET()).json()).resolves.toMatchObject({automaticRenewalAvailable:true});
 const response=await POST(request({planId:'p',billingCycle:'monthly',autoRenew:true}));
 expect(response.status).toBe(200);
 expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({
  allowRecurringPayment:true,paymentChannels:['card'],currencyCode:'NGN',
  logoUrl:'https://trackasuwa.vercel.app/brand/logos/trackasuwa_primary_color_transparent.png',
 });
 vi.unstubAllEnvs();
});
it('retries temporary Zainpay gateway failures and keeps the same checkout reference',async()=>{
 mocks.fetch.mockResolvedValueOnce(new Response('<html>bad gateway</html>',{status:502})).mockResolvedValueOnce(new Response(JSON.stringify({code:'00',data:'https://pay.zainpay.ng/checkout'})));
 const response=await POST(request({planId:'p',billingCycle:'monthly'}));
 expect(response.status).toBe(200);expect(mocks.fetch).toHaveBeenCalledTimes(2);
 const first=JSON.parse(mocks.fetch.mock.calls[0][1].body);const second=JSON.parse(mocks.fetch.mock.calls[1][1].body);
 expect(first.txnRef).toBe(second.txnRef);
});
it('returns a retryable message when Zainpay remains unavailable',async()=>{
 mocks.fetch.mockResolvedValue(new Response('<html>bad gateway</html>',{status:502}));
 const response=await POST(request({planId:'p',billingCycle:'monthly'}));
 expect(response.status).toBe(503);expect(mocks.fetch).toHaveBeenCalledTimes(3);
 expect(await response.json()).toMatchObject({error:expect.stringContaining('temporarily unavailable')});
});
it.each([new Response('{"code":"04","description":"Invalid mobile"}',{status:400}),new Response('{"code":"04","description":"Rejected"}',{status:200})])('does not label a provider rejection as a temporary outage',async providerResponse=>{
 mocks.fetch.mockResolvedValue(providerResponse);
 const response=await POST(request({planId:'p',billingCycle:'monthly'}));
 expect(response.status).toBe(502);
 expect(mocks.fetch).toHaveBeenCalledTimes(1);
 expect(await response.json()).toMatchObject({error:expect.stringContaining('rejected this checkout'),reference:expect.stringMatching(/^TT-/)});
});
