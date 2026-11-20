import {LEGAL_VERSION} from '../src/lib/legal.js';



import {randomBytes,randomUUID,createHmac,createCipheriv,createDecipheriv,timingSafeEqual} from 'node:crypto';

export class HttpError extends Error { constructor(status,message){super(message);this.status=status;} }

const fail=(status,message)=>{throw new HttpError(status,message)};

const env=n=>{const v=process.env[n];if(!v)fail(503,'Premium service configuration is incomplete');return v;};

export const canonicalKey=k=>{if(typeof k!=='string')fail(400,'Premium key required');const s=k.trim().toUpperCase();if(!/^REIYA-P-[A-F0-9]{64}$/.test(s))fail(400,'Invalid Premium key format');return s;};

export const digest=(kind,value)=>createHmac('sha256',env('PREMIUM_KEY_PEPPER')).update(kind+':'+value).digest('hex');

export function seal(value,context){const key=Buffer.from(env('PREMIUM_WRAPPING_KEY'),'hex');if(key.length!==32)fail(503,'Invalid server wrapping key');const nonce=randomBytes(12),c=createCipheriv('aes-256-gcm',key,nonce);c.setAAD(Buffer.from(context));return Buffer.concat([nonce,c.update(value,'utf8'),c.final(),c.getAuthTag()]).toString('base64');}

export function unseal(value,context){const b=Buffer.from(value,'base64'),c=createDecipheriv('aes-256-gcm',Buffer.from(env('PREMIUM_WRAPPING_KEY'),'hex'),b.subarray(0,12));c.setAAD(Buffer.from(context));c.setAuthTag(b.subarray(-16));return Buffer.concat([c.update(b.subarray(12,-16)),c.final()]).toString('utf8');}

export async function db(path,method='GET',body){const url=env('SUPABASE_URL').replace(/\/$/,''),key=process.env.SUPABASE_SECRET_KEY||env('SUPABASE_SERVICE_ROLE_KEY');const r=await fetch(url+'/rest/v1/'+path,{method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'return=representation'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});if(!r.ok){const e=await r.json().catch(()=>({}));if(e.code==='P0001'&&e.message==='Invalid or inactive Premium key')fail(401,e.message);if(e.code==='P0001'&&e.message==='Device limit reached; deactivate another device')fail(409,e.message);fail(503,'Premium database request failed');}return r.status===204?null:r.json();}

export const rpc=(name,body)=>db('rpc/reiya_premium_'+name,'POST',body);

export async function limit(bucket,max=30,seconds=600){if(!await rpc('rate',{p_bucket:digest('rate',bucket),p_limit:max,p_seconds:seconds}))fail(429,'Too many requests; try again later');}

let paypalToken;

export async function paypal(path,method='GET',body,idempotency){const base=process.env.PAYPAL_SANDBOX==='true'?'https://api-m.sandbox.paypal.com':'https://api-m.paypal.com';if(!paypalToken||paypalToken.until<Date.now()){const r=await fetch(base+'/v1/oauth2/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(env('PAYPAL_CLIENT_ID')+':'+env('PAYPAL_CLIENT_SECRET')).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials',signal:AbortSignal.timeout(15000)});if(!r.ok)fail(503,'PayPal connection failed');const t=await r.json();paypalToken={value:t.access_token,until:Date.now()+(t.expires_in-60)*1000};}const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+paypalToken.value,'Content-Type':'application/json',...(idempotency?{'PayPal-Request-Id':idempotency}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});if(!r.ok)fail(502,'PayPal request failed');return r.status===204?{}:r.json();}

export function verifyPlan(plan,name){const cycle=plan.billing_cycles?.find(c=>c.tenure_type==='REGULAR');const expected=name==='monthly'?'3.00':'30.00';if(plan.status!=='ACTIVE'||plan.billing_cycles?.some(c=>c.tenure_type==='TRIAL')||cycle?.frequency?.interval_count!==1||cycle?.frequency?.interval_unit!==(name==='monthly'?'MONTH':'YEAR')||Number(cycle?.pricing_scheme?.fixed_price?.value)!==Number(expected)||cycle?.pricing_scheme?.fixed_price?.currency_code!=='EUR')fail(503,'Premium plan must match the configured EUR price and billing period');return plan;}

const planId=plan=>{if(!['monthly','yearly'].includes(plan))fail(400,'Unknown Premium plan');return env(plan==='monthly'?'PAYPAL_PREMIUM_MONTHLY_PLAN_ID':'PAYPAL_PREMIUM_YEARLY_PLAN_ID');};

export function validateConsent(consent,plan){if(consent?.accepted!==true||consent?.version!==LEGAL_VERSION||consent?.plan!==plan)fail(400,'Accept the current subscription Terms and billing agreement before checkout');return {version:LEGAL_VERSION,accepted:true,plan,amount:plan==='yearly'?'30.00':'3.00',currency:'EUR',accepted_at:new Date().toISOString()};}

export async function checkout(plan,ip,localReturnOrigin,consent){const legal=validateConsent(consent,plan);await limit('checkout:'+ip,8,3600);verifyPlan(await paypal('/v1/billing/plans/'+planId(plan)),plan);const id=randomUUID(),claim=randomBytes(32).toString('hex'),origin=new URL(localReturnOrigin||env('SITE_URL'));const sandboxLocal=localReturnOrigin&&process.env.PAYPAL_SANDBOX==='true'&&origin.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname);if(origin.protocol!=='https:'&&!sandboxLocal)fail(503,'HTTPS website URL required');await db('reiya_premium_orders','POST',{id,plan,claim_hash:digest('claim',claim),legal_consent:{...legal,request_hash:digest('consent',ip)}});const sub=await paypal('/v1/billing/subscriptions','POST',{plan_id:planId(plan),custom_id:id,application_context:{brand_name:'Reiya Premium',user_action:'SUBSCRIBE_NOW',return_url:origin.origin+'/premium?purchase='+id,cancel_url:origin.origin+'/premium?cancelled=1'}},id);if(!/^I-[A-Z0-9]+$/.test(sub.id))fail(502,'Invalid PayPal subscription');await db('reiya_premium_orders?id=eq.'+id,'PATCH',{paypal_subscription_id:sub.id});const approve=sub.links?.find(l=>l.rel==='approve')?.href;if(!approve||!/^https:\/\/(www\.)?(sandbox\.)?paypal\.com\//.test(approve))fail(502,'Missing PayPal approval link');return {purchase_id:id,claim_secret:claim,approval_url:approve};}

export function paidPeriod(sub,expectedPlan,now=Date.now()){

 const yearly=expectedPlan===process.env.PAYPAL_PREMIUM_YEARLY_PLAN_ID,amount=yearly?30:3;

 if(sub.status!=='ACTIVE'||sub.plan_id!==expectedPlan||Number(sub.billing_info?.last_payment?.amount?.value)!==amount||sub.billing_info?.last_payment?.amount?.currency_code!=='EUR')fail(409,'Waiting for PayPal payment confirmation');

 const paid=Date.parse(sub.billing_info.last_payment.time);if(!Number.isFinite(paid)||paid>now+300000)fail(409,'Waiting for a paid subscription period');

 const end=new Date(paid),day=end.getUTCDate();end.setUTCDate(1);if(yearly)end.setUTCFullYear(end.getUTCFullYear()+1);else end.setUTCMonth(end.getUTCMonth()+1);

 const lastDay=new Date(Date.UTC(end.getUTCFullYear(),end.getUTCMonth()+1,0)).getUTCDate();end.setUTCDate(Math.min(day,lastDay));

 // An unpaid renewal can move next_billing_time. Entitlement is bounded by the last actual payment.

 const next=Date.parse(sub.billing_info.next_billing_time),until=Number.isFinite(next)&&next>paid?Math.min(end.getTime(),next):end.getTime();

 if(until<=now)fail(409,'Paid subscription period expired');return new Date(until).toISOString();

}

export function payerInfo(sub){const email=sub?.subscriber?.email_address,id=sub?.subscriber?.payer_id;return {payer_email:typeof email==='string'&&email.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)?email.toLowerCase():null,payer_id:typeof id==='string'&&/^[2-9A-HJ-NP-Z]{13}$/.test(id)?id:null};}

async function fulfill(order){if(order.refunded_at)fail(409,'This purchase has been refunded');const sub=await paypal('/v1/billing/subscriptions/'+order.paypal_subscription_id);if(sub.custom_id!==order.id)fail(403,'Purchase does not match subscription');const expires=paidPeriod(sub,planId(order.plan));await db('reiya_premium_orders?id=eq.'+order.id,'PATCH',payerInfo(sub));const key='REIYA-P-'+randomBytes(32).toString('hex').toUpperCase(),cloudKey=randomBytes(32).toString('base64');await rpc('fulfill',{p_order:order.id,p_subscription:sub.id,p_key_hash:digest('license',key),p_key_cipher:seal(key,'delivery:'+order.id),p_cloud_cipher:seal(cloudKey,'cloud'),p_expires:expires});const stored=(await db('reiya_premium_orders?id=eq.'+order.id+'&select=key_ciphertext'))[0];if(stored?.key_ciphertext)await db('reiya_premium_orders?id=eq.'+order.id+'&key_plain=is.null','PATCH',{key_plain:unseal(stored.key_ciphertext,'delivery:'+order.id)});return expires;}

const uuid=v=>{if(typeof v!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v))fail(400,'Invalid identifier');return v;};

export async function receipt(id,claim,ip){uuid(id);await limit('receipt:'+ip,40,600);if(typeof claim!=='string'||! /^[a-f0-9]{64}$/.test(claim))fail(403,'Purchase recovery token required');let order=(await db('reiya_premium_orders?id=eq.'+id+'&select=*'))?.[0];if(!order||!timingSafeEqual(Buffer.from(order.claim_hash),Buffer.from(digest('claim',claim))))fail(403,'Invalid purchase recovery token');if(Date.now()-Date.parse(order.created_at)>48*3600000)fail(410,'Key delivery window expired; contact purchase support');if(!order.paypal_subscription_id)fail(409,'Payment is still being prepared');await fulfill(order);order=(await db('reiya_premium_orders?id=eq.'+id+'&select=*'))[0];await db('reiya_premium_orders?id=eq.'+id,'PATCH',{delivered_at:new Date().toISOString()});let email_delivery='failed';try{email_delivery=await (await import('./purchaseMail.mjs')).mailPurchase(order);}catch{}return {key:unseal(order.key_ciphertext,'delivery:'+id),purchase_id:id,email_delivery};}

export async function activate(key,device,name,ip){await limit('activate:'+ip,30,600);key=canonicalKey(key);if(typeof device!=='string'||! /^[a-f0-9]{64}$/i.test(device))fail(400,'Invalid device identifier');const token=randomBytes(32).toString('hex');const a=await rpc('activate',{p_hash:digest('license',key),p_device:digest('device',device),p_token:digest('session',token),p_name:typeof name==='string'?name.trim().slice(0,48):''});if(!a)fail(401,'Inactive Premium key');return {...a,cloud_key_ciphertext:undefined,cloud_key:unseal(a.cloud_key_ciphertext,'cloud'),token,premium:true};}

export async function authorize(token){if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))fail(401,'Premium session required');const a=await rpc('authorize',{p_hash:digest('session',token)});if(!a)fail(401,'Premium session expired or subscription inactive');return a;}

export function validCiphertext(c){if(typeof c!=='string'||c.length>3000000||! /^[A-Za-z0-9+/]+={0,2}$/.test(c)||Buffer.from(c,'base64').length<28)fail(400,'Invalid encrypted backup');return c;}

export function safeMetadata(m={}){return {version:1,accounts:Math.max(0,Math.min(100000,Number(m.accounts)||0)),files:Math.max(0,Math.min(1000,Number(m.files)||0)),bytes:Math.max(0,Math.min(2000000,Number(m.bytes)||0))};}

export async function backup(method,a,body,id){await limit('backup:'+a.profile_id,120,3600);if(method==='POST'){await limit('upload:'+a.profile_id,20,3600);return {id:await rpc('save_backup',{p_profile:a.profile_id,p_cipher:validCiphertext(body.ciphertext),p_metadata:safeMetadata(body.metadata)})};}if(method==='GET'){const cutoff=encodeURIComponent(new Date(Date.now()-15*86400000).toISOString());const retained='&created_at=gt.'+cutoff;if(id){const row=(await db('reiya_premium_backups?profile_id=eq.'+a.profile_id+'&id=eq.'+uuid(id)+retained+'&select=id,ciphertext,metadata,created_at'))[0];if(!row)fail(404,'Backup not found');return row;}return {backups:await db('reiya_premium_backups?profile_id=eq.'+a.profile_id+retained+'&select=id,metadata,created_at&order=created_at.desc&limit=5')};}if(method==='DELETE'){uuid(id);await db('reiya_premium_backups?profile_id=eq.'+a.profile_id+'&id=eq.'+id,'DELETE');return {deleted:true};}fail(405,'Method not allowed');}

export async function deactivate(a){await db('reiya_premium_sessions?license_id=eq.'+a.license_id+'&device_hash=eq.'+a.device_hash,'DELETE');await db('reiya_premium_devices?license_id=eq.'+a.license_id+'&device_hash=eq.'+a.device_hash,'DELETE');return {deactivated:true};}

export async function webhook(headers,event){for(const name of ['paypal-auth-algo','paypal-cert-url','paypal-transmission-id','paypal-transmission-sig','paypal-transmission-time']){if(typeof headers[name]!=='string'||!headers[name].trim()||headers[name].length>4096)fail(401,'Missing PayPal webhook signature');}const verified=await paypal('/v1/notifications/verify-webhook-signature','POST',{auth_algo:headers['paypal-auth-algo'],cert_url:headers['paypal-cert-url'],transmission_id:headers['paypal-transmission-id'],transmission_sig:headers['paypal-transmission-sig'],transmission_time:headers['paypal-transmission-time'],webhook_id:env('PAYPAL_WEBHOOK_ID'),webhook_event:event});if(verified.verification_status!=='SUCCESS')fail(401,'Invalid PayPal webhook signature');let sid=event.resource?.billing_agreement_id||(event.event_type?.startsWith('BILLING.SUBSCRIPTION.')?event.resource?.id:null);if(!sid&&['PAYMENT.SALE.REFUNDED','PAYMENT.SALE.REVERSED','CUSTOMER.DISPUTE.CREATED'].includes(event.event_type)){const saleId=event.resource?.sale_id||event.resource?.disputed_transactions?.[0]?.seller_transaction_id;if(typeof saleId==='string'&&/^[A-Z0-9]+$/.test(saleId)){const sale=await paypal('/v1/payments/sale/'+saleId);sid=sale.billing_agreement_id;}}if(!sid||! /^I-[A-Z0-9]+$/.test(sid))return {received:true};const order=(await db('reiya_premium_orders?paypal_subscription_id=eq.'+sid+'&select=*'))[0];if(!order)return {received:true};if(event.event_type==='PAYMENT.SALE.REFUNDED'){const refund=event.resource?.state==='completed'?event.resource:await paypal('/v1/payments/refund/'+event.resource.id);if(refund.state==='completed')await rpc('refund_finalize',{p_order:order.id});return {received:true};}if(event.event_type==='PAYMENT.SALE.REVERSED'||event.event_type==='CUSTOMER.DISPUTE.CREATED'){await db('reiya_premium_licenses?paypal_subscription_id=eq.'+sid,'PATCH',{revoked:true});return {received:true};}const sub=await paypal('/v1/billing/subscriptions/'+sid);if(sub.status==='ACTIVE'){try{await fulfill(order);}catch(e){if(e.status!==409)throw e;}try{const expires=paidPeriod(sub,planId(order.plan));await db('reiya_premium_licenses?paypal_subscription_id=eq.'+sid,'PATCH',{status:'active',expires_at:expires});}catch(e){if(e.status!==409)throw e;}}else if(sub.status!=='CANCELLED'){await db('reiya_premium_licenses?paypal_subscription_id=eq.'+sid,'PATCH',{status:'inactive'});}return {received:true};}

export async function configuration(){const plans=[];for(const name of ['monthly','yearly']){const id=process.env[name==='monthly'?'PAYPAL_PREMIUM_MONTHLY_PLAN_ID':'PAYPAL_PREMIUM_YEARLY_PLAN_ID'];if(id){const plan=verifyPlan(await paypal('/v1/billing/plans/'+id),name);const cycle=plan.billing_cycles?.find(c=>c.tenure_type==='REGULAR');if(plan.status==='ACTIVE'&&cycle?.pricing_scheme?.fixed_price)plans.push({id:name,price:cycle.pricing_scheme.fixed_price.value,currency:cycle.pricing_scheme.fixed_price.currency_code});}}return {plans};}


export async function refundStatus(key,ip){await limit("refund-check:"+ip,120,600);const hash=digest("license",canonicalKey(key));const licenses=await db("reiya_premium_licenses?key_hash=eq."+hash+"&select=order_id");if(!licenses[0])fail(401,"Invalid Premium key");const o=(await db("reiya_premium_orders?id=eq."+licenses[0].order_id+"&select=refunded_at,local_wipe_requested"))[0];return {refunded:!!o?.refunded_at,erase_local_data:!!o?.refunded_at&&o.local_wipe_requested===true};}

export async function keyStatus(key,ip){await limit('key-status:'+ip,120,600);const state=await rpc('key_state',{p_hash:digest('license',canonicalKey(key))});if(!state)fail(401,'Invalid Premium key');return state;}
export async function syncMetadata(a,body){if('cookie' in body||'password' in body)fail(400,'Credentials belong only in encrypted backups, not metadata sync');await limit('metadata:'+a.profile_id,120,600);const username=String(body.username||'');if(!/^[A-Za-z0-9_]{1,32}$/.test(username)||!/^[a-f0-9]{64}$/.test(body.ownership_hash||''))fail(400,'Invalid metadata ownership proof');const safe={username,display_name:String(body.display_name||'').slice(0,100),robux:Math.max(0,Math.min(1000000000000,Math.trunc(Number(body.robux)||0)))};return await rpc('sync_metadata',{p_profile:a.profile_id,p_metadata:safe,p_cookie_hash:body.ownership_hash});}
