import { createClient } from "npm:@supabase/supabase-js@2";
type O=Record<string,any>;
const BASE="https://5sim.net/v1";
const H={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"content-type, apikey, x-sparkle-number-worker","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:H});
const str=(x:unknown)=>String(x??"").trim();
const OK=new Set(["FINISHED","SUCCESS","SUCCESSFUL","COMPLETED"]);
const BAD=new Set(["CANCELED","CANCELLED","TIMEOUT","FAILED","FAILURE","REJECTED","BANNED","EXPIRED"]);
const good=(s:string)=>OK.has(s.toUpperCase()), bad=(s:string)=>BAD.has(s.toUpperCase());
const appBad=(s:string)=>["CANCELED","CANCELLED","TIMEOUT","EXPIRED"].includes(s.toUpperCase())?"cancelled":"failed";
function sms(d:any){for(const r of Array.isArray(d?.sms)?d.sms:[]){const t=str(r?.text);let c=str(r?.code);if(!c&&t){const m=/\b(?:code|otp|verification(?:\s+code)?|pin)\b[^A-Z0-9]{0,12}([A-Z0-9]{4,10})/i.exec(t);if(m)c=m[1];}if(c||t)return{code:c,text:t};}return{code:"",text:""};}
async function authorised(req:Request){const v=req.headers.get("x-sparkle-number-worker")||"";if(!/^[a-f0-9]{64}$/.test(v))return false;const url=Deno.env.get("SUPABASE_URL"),service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");if(!url||!service)return false;const admin=createClient(url,service,{auth:{persistSession:false,autoRefreshToken:false}});const checked=await admin.rpc("sparkle_check_number_worker_token",{p_token:v});return !checked.error&&checked.data===true;}
async function api(path:string){const key=Deno.env.get("FIVESIM_API_KEY");if(!key)throw Error("5SIM config missing");const r=await fetch(BASE+path,{headers:{Authorization:"Bearer "+key,Accept:"application/json"},signal:AbortSignal.timeout(12000)});const raw=await r.text();let data:any;try{data=JSON.parse(raw);}catch{data={message:raw};}return{ok:r.ok,status:r.status,data};}
async function history(id:string){try{const r=await api("/user/orders?category=activation&limit=100&offset=0&order=id&reverse=true");const rows=Array.isArray(r.data?.Data)?r.data.Data:[];return r.ok?rows.find((x:O)=>String(x?.id??"")===id)||null:null;}catch{return null;}}
async function finish(admin:any,id:string,status:"success"|"failed"|"cancelled",resp:O,error:string|null){return await admin.rpc("sparkle_finish_sms_otp",{p_request_id:id,p_status:status,p_provider_response:resp,p_error:error});}
function countryKey(v: unknown) {
 const s=str(v).toLowerCase();
 if(["us","usa","united states","united states of america"].includes(s))return "usa";
 if(["ca","canada"].includes(s))return "canada";
 return s;
}
async function recoverProviderOrder(admin:any,o:any,rows:any[]) {
 const created=Date.parse(str(o.created_at));
 if(!Number.isFinite(created))return false;
 const product=str(o.service_name).toLowerCase();
 const country=countryKey(o.country);
 const candidates=rows.filter((row:O)=>{
  const id=str(row?.id), rowProduct=str(row?.product??row?.service).toLowerCase();
  const rowCountry=countryKey(row?.country);
  const rowCreated=Date.parse(str(row?.created_at));
  return /^\d{1,20}$/.test(id) && rowProduct===product && rowCountry===country
   && Number.isFinite(rowCreated) && Math.abs(rowCreated-created)<=180000;
 });
 // Never attach a supplier order unless exactly one candidate matches.
 if(candidates.length!==1)return false;
 const match=candidates[0], id=str(match.id), details=sms(match);
 const response={status:str(match.status).toUpperCase(),operator:str(match.operator),
  price_usd:Number.isFinite(Number(match.price))?Number(match.price):null,
  expires_at:match.expires||null,sms_code:details.code||null,sms_text:details.text||null,
  recovered_from_history:true};
 const saved=await admin.from("sparkle_sms_otp_orders").update({
  provider_request_id:id,phone_number:str(match.phone)||null,
  provider_response:response,updated_at:new Date().toISOString()
 }).eq("id",o.id).eq("status",o.status).is("provider_request_id",null)
   .select("id").maybeSingle();
 if(saved.error||!saved.data)return false;
 o.provider_request_id=id;o.phone_number=str(match.phone)||null;o.provider_response=response;
 return true;
}
async function settleUnlinkedOrder(admin:any,o:any,rows:any[],historyComplete:boolean,historyPages:number,historyStatus:number) {
 const stored=o.provider_response&&typeof o.provider_response==="object"?o.provider_response:{};
 const supplierStatus=str(stored.status).toUpperCase();
 if(bad(supplierStatus)||supplierStatus==="NO_NUMBER_ISSUED") {
  const appStatus=supplierStatus==="NO_NUMBER_ISSUED"?"failed":appBad(supplierStatus);
  const response={...stored,status:supplierStatus};
  const f=await finish(admin,o.request_id,appStatus,response,
   supplierStatus==="NO_NUMBER_ISSUED"
    ?"5SIM activation history confirmed that no number was issued."
    :"5SIM confirmed terminal status: "+supplierStatus);
  return !f.error&&f.data?.success===true?"refunded":"review";
 }
 if(good(supplierStatus)||["PENDING","RECEIVED"].includes(supplierStatus)||
    str(o.phone_number)||str(stored.sms_code)) return "review";
 const created=Date.parse(str(o.created_at));
 if(!historyComplete||!Number.isFinite(created)||Date.now()-created<5*60_000) return "waiting";
 const country=countryKey(o.country);
 const ambiguous=rows.some((row:O)=>{
  if(countryKey(row?.country)!==country)return false;
  const t=Date.parse(str(row?.created_at));
  if(!Number.isFinite(t))return true;
  return Math.abs(t-created)<=180000;
 });
 if(ambiguous)return "review";
 const checkedAt=new Date().toISOString();
 const proof={...stored,status:"NO_NUMBER_ISSUED",reconciliation:{
  source:"5SIM activation order history",checked_at:checkedAt,
  pages_checked:historyPages,http_status:historyStatus,
  result:"complete_history_window_has_no_activation_for_country_and_purchase_time"
 }};
 const f=await finish(admin,o.request_id,"failed",proof,
  "5SIM activation history was fully checked and no activation or phone number was created for this purchase.");
 return !f.error&&f.data?.success===true?"refunded":"review";
}
function airtimeStatus(v:unknown){return str(v).toLowerCase().replace(/[\s-]+/g,"_");}
function airtimeNumber(v:any){if(v===null||v===undefined||str(v)==="")return NaN;const n=Number(v);return Number.isFinite(n)?n:NaN;}
async function reconcilePendingAirtime(admin:any){
 const key=Deno.env.get("GSUBZ_API_KEY");
 const counts={checked:0,completed:0,refunded:0,pending:0,review:0,skipped:0};
 if(!key)return {...counts,configured:false};
 const q=await admin.from("wallet_transactions")
  .select("id,user_id,reference,amount,service,status,metadata,created_at")
  .eq("status","pending").eq("service","Airtime")
  .order("created_at",{ascending:true}).limit(20);
 if(q.error)return {...counts,configured:true,error:"Could not load pending Airtime transactions."};
 for(const tx of q.data||[]){
  const meta=tx.metadata&&typeof tx.metadata==="object"?tx.metadata:{};
  const due=Date.parse(str(meta.sparkleAirtimeNextCheckAt));
  if(Number.isFinite(due)&&due>Date.now()){counts.skipped++;continue;}
  if(!/^SPK-AT-[A-Za-z0-9_-]{8,100}$/i.test(str(tx.reference))){counts.review++;continue;}
  counts.checked++;
  let provider:any=null,httpStatus=0;
  try{
   const form=new FormData();form.append("api",key);form.append("requestID",str(tx.reference));
   const response=await fetch("https://api.gsubz.com/api/verify/",{
    method:"POST",headers:{Authorization:"Bearer "+key,Accept:"application/json"},
    body:form,signal:AbortSignal.timeout(20000)});
   httpStatus=response.status;
   const raw=await response.text();try{provider=JSON.parse(raw);}catch{provider={raw:raw.slice(0,400)};}
  }catch{
   provider={verification_error:"GSubz verification request failed"};
  }
  const status=airtimeStatus(provider?.status??provider?.data?.status??provider?.transaction_status);
  const code=str(provider?.code??provider?.data?.code??httpStatus);
  const description=str(provider?.description??provider?.data?.description??provider?.content?.description).toUpperCase();
  const notFound=code==="404"||httpStatus===404||description.includes("CONTENT_NOT_FOUND");
  const successful=["successful","success","completed","complete","transaction_successful"].includes(status);
  const failed=["failed","failure","error","rejected","cancelled","canceled","transaction_failed","transaction_failure"].includes(status);
  const paid=airtimeNumber(provider?.amountPaid??provider?.amount_paid);
  const refunded=airtimeNumber(provider?.amountRefunded??provider?.amount_refunded);
  let action:"success"|"failure"|"pending"="pending";
  let state="needs_review";
  let reason="GSubz has not confirmed a final Airtime result.";
  if(successful){action="success";state="completed";reason="";}
  else if(failed&&!notFound&&(paid===0||(Number.isFinite(refunded)&&refunded>0))){
   action="failure";state="refunded";reason="";
  }else if(notFound){
   reason="GSubz could not find this Airtime requestID. This is not proof of failure; funds remain reserved.";
  }else if(failed){
   reason="GSubz reports failure but does not confirm that the supplier charge was reversed.";
  }
  const attempts=Math.max(0,Number(meta.sparkleAirtimeReconcileAttempts||0))+1;
  const delay=attempts<=1?2*60_000:attempts<=3?5*60_000:15*60_000;
  const next=new Date(Date.now()+delay).toISOString();
  const pmeta={
   ...meta,provider_check:provider,airtimeReconciliationSource:"scheduled_worker",
   sparkleAirtimeReconcileAttempts:attempts,sparkleAirtimeLastCheckedAt:new Date().toISOString(),
   sparkleAirtimeLastHttpStatus:httpStatus||null,sparkleAirtimeNextCheckAt:action==="pending"?next:null,
   airtimeTrackingState:state,airtimeTrackingIssue:reason||null};
  const settled=await admin.rpc("sparkle_airtime_wallet_action",{
   p_user_id:tx.user_id,p_action:action,p_reference:tx.reference,p_amount:Number(tx.amount),
   p_service:"Airtime",p_phone:str(meta.phone),p_metadata:pmeta});
  if(settled.error||settled.data?.success!==true){counts.review++;continue;}
  if(action==="success")counts.completed++;
  else if(action==="failure")counts.refunded++;
  else counts.pending++;
 }
 return {...counts,configured:true};
}
async function process(admin:any,o:any){
 const id=str(o.provider_request_id);if(!/^\d{1,20}$/.test(id))return"waiting";
 let r=await api("/user/check/"+encodeURIComponent(id));if(!r.ok||!r.data||typeof r.data!=="object")return"waiting";
 let d=r.data,s=str(d.status).toUpperCase(),m=sms(d),phone=str(d.phone||o.phone_number),stored=o.provider_response||{};
 if(!m.code&&(s==="RECEIVED"||good(s))){const h=await history(id);if(h){d=h;s=str(d.status||s).toUpperCase();m=sms(d);phone=str(d.phone||phone);}}
 if(bad(s)){const f=await finish(admin,o.request_id,appBad(s),{...stored,status:s,expires_at:d.expires||stored.expires_at||null},"5SIM confirmed terminal status: "+s);return !f.error&&f.data?.success===true?"refunded":"review";}
 if(m.code){
  if(!good(s)){try{const f=await api("/user/finish/"+encodeURIComponent(id));if(f.ok&&good(str(f.data?.status))){d=f.data;s=str(d.status).toUpperCase();const z=sms(d);if(z.code)m=z;}else{const q=await api("/user/check/"+encodeURIComponent(id));if(q.ok&&q.data){d=q.data;s=str(d.status).toUpperCase();const z=sms(d);if(z.code)m=z;}}}catch{}}
  if(bad(s)){const f=await finish(admin,o.request_id,appBad(s),{...stored,status:s,sms_code:m.code,sms_text:m.text||null},"5SIM confirmed terminal status: "+s);return !f.error&&f.data?.success===true?"refunded":"review";}
  if(good(s)&&m.code){const final={status:"FINISHED",price_usd:stored.price_usd??d.price??null,expires_at:d.expires||stored.expires_at||null,sms_code:m.code,sms_text:m.text||null};const f=await finish(admin,o.request_id,"success",final,null);if(f.error||f.data?.success!==true)return"review";await admin.from("sparkle_sms_otp_orders").update({phone_number:phone,provider_response:final,updated_at:new Date().toISOString()}).eq("id",o.id);return"completed";}
 }
 if(!m.code&&["PENDING","RECEIVED"].includes(s)){const exp=Date.parse(str(d.expires||stored.expires_at));if(Number.isFinite(exp)&&exp<=Date.now()){try{const c=await api("/user/cancel/"+encodeURIComponent(id));if(c.ok&&c.data){d=c.data;s=str(d.status).toUpperCase();m=sms(d);phone=str(d.phone||phone);}}catch{}if(!m.code&&!bad(s)){try{const q=await api("/user/check/"+encodeURIComponent(id));if(q.ok&&q.data){d=q.data;s=str(d.status).toUpperCase();m=sms(d);phone=str(d.phone||phone);}}catch{}}if(!m.code&&bad(s)){const f=await finish(admin,o.request_id,appBad(s),{...stored,status:s,expires_at:d.expires||stored.expires_at||null},"5SIM confirmed expired/cancelled status: "+s);return !f.error&&f.data?.success===true?"refunded":"review";}}}
 const saved=await admin.from("sparkle_sms_otp_orders").update({phone_number:phone||o.phone_number,provider_response:{...stored,status:s||"UNKNOWN",sms_code:m.code||stored.sms_code||null,sms_text:m.text||stored.sms_text||null,expires_at:d.expires||stored.expires_at||null},updated_at:new Date().toISOString()}).eq("id",o.id);
 return saved.error?"review":"waiting";
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return out({success:false,message:"POST required"},405);
 if(!(await authorised(req)))return out({success:false,message:"Not authorised"},401);
 let b:any={};try{b=await req.json();}catch{return out({success:false,message:"Invalid body"},400);}
 if(b?.action!=="number_reconciliation_worker")return out({success:false,message:"Unsupported action"},400);
 const url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");if(!url||!key)return out({success:false,message:"Worker not configured"},503);
 const admin=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
 const cutoff=new Date(Date.now()-45000).toISOString();
 const q=await admin.from("sparkle_sms_otp_orders")
  .select("id,request_id,service_name,country,created_at,phone_number,provider_request_id,provider_response,status,updated_at")
  .in("status",["pending","unknown"])
  .or("provider_request_id.is.null,updated_at.lt."+cutoff)
  .order("updated_at",{ascending:true}).limit(25);
 if(q.error)return out({success:false,message:"Could not load pending orders"},503);
 const pending=q.data||[];
 const unlinked=pending.filter((o:any)=>!o.provider_request_id);
 let historyRows:O[]=[],historyPages=0,historyStatus=0,historyComplete=false;
 let historyCompletionReason="not_needed";
 if(unlinked.length){
  const times=unlinked.map((o:any)=>Date.parse(str(o.created_at))).filter(Number.isFinite);
  const earliest=times.length?Math.min(...times):Date.now();
  const limit=100;
  historyCompletionReason="page_limit_or_unavailable";
  // 5SIM's offset is a record offset, not a page number.
  for(let offset=0;offset<2500;offset+=limit){
   try{
    const h=await api("/user/orders?category=activation&limit="+limit+"&offset="+offset+"&order=id&reverse=true");
    historyPages++;historyStatus=h.status;
    if(!h.ok||!Array.isArray(h.data?.Data)){historyCompletionReason="provider_history_unavailable";break;}
    const pageRows=h.data.Data as O[];
    if(!pageRows.length){
     const total=Number(h.data?.Total);
     if(Number.isFinite(total)&&total>offset){historyCompletionReason="empty_page_before_total";break;}
     historyComplete=true;historyCompletionReason="end_of_history";break;
    }
    historyRows.push(...pageRows);
    const dates=pageRows.map((row:O)=>Date.parse(str(row?.created_at))).filter(Number.isFinite);
    const total=Number(h.data?.Total);
    if(Number.isFinite(total)&&total>=0&&offset+pageRows.length>=total){
     historyComplete=true;historyCompletionReason="provider_total_reached";break;
    }
    if(pageRows.length<limit){historyComplete=true;historyCompletionReason="end_of_history";break;}
    if(dates.length&&Math.min(...dates)<earliest-180000){
     historyComplete=true;historyCompletionReason="older_than_purchase_window";break;
    }
    if(!dates.length){historyCompletionReason="history_dates_unavailable";break;}
   }catch{historyCompletionReason="provider_history_request_failed";break;}
  }
 }
const recoveryDiagnostics=unlinked.map((o:any)=>{
  const created=Date.parse(str(o.created_at)),product=str(o.service_name).toLowerCase(),country=countryKey(o.country);
  let serviceMatches=0,countryMatches=0,timeMatches=0,exactMatches=0;
  for(const row of historyRows){
   const serviceOk=str(row?.product??row?.service).toLowerCase()===product;
   const countryOk=countryKey(row?.country)===country;
   const rowCreated=Date.parse(str(row?.created_at));
   const timeOk=Number.isFinite(created)&&Number.isFinite(rowCreated)&&Math.abs(rowCreated-created)<=180000;
   if(serviceOk)serviceMatches++;
   if(countryOk)countryMatches++;
   if(timeOk)timeMatches++;
   if(serviceOk&&countryOk&&timeOk&&/^\\d{1,20}$/.test(str(row?.id)))exactMatches++;
  }
  return {serviceMatches,countryMatches,timeMatches,exactMatches};
 });
 const counts={checked:0,completed:0,refunded:0,no_number_refunded:0,waiting:0,review:0,skipped:0,recovered:0};
 for(const o of pending){
  const stamp=new Date().toISOString();
  const claim=await admin.from("sparkle_sms_otp_orders").update({updated_at:stamp})
   .eq("id",o.id).eq("status",o.status).eq("updated_at",o.updated_at)
   .select("id").maybeSingle();
  if(claim.error||!claim.data){counts.skipped++;continue;}
  counts.checked++;
  try{
   if(!o.provider_request_id){
    if(historyRows.length){
     const recovered=await recoverProviderOrder(admin,o,historyRows);
     if(recovered)counts.recovered++;
    }
    if(!o.provider_request_id){
     const settled=await settleUnlinkedOrder(admin,o,historyRows,historyComplete,historyPages,historyStatus);
     if(settled==="refunded"){counts.refunded++;counts.no_number_refunded++;continue;}
     if(settled==="review"){counts.review++;continue;}
     counts.waiting++;continue;
    }
   }
   const r=await process(admin,o);
   if(r==="completed")counts.completed++;
   else if(r==="refunded")counts.refunded++;
   else if(r==="review")counts.review++;
   else counts.waiting++;
  }catch{counts.waiting++;}
 }
 const airtime=await reconcilePendingAirtime(admin);
 const historyDates=historyRows.map((row:O)=>Date.parse(str(row?.created_at))).filter(Number.isFinite).sort((a:number,b:number)=>a-b);
 const nearestTimeDifferences=unlinked.map((o:any)=>{
  const created=Date.parse(str(o.created_at)),product=str(o.service_name).toLowerCase(),country=countryKey(o.country);
  const deltas=historyRows.filter((row:O)=>str(row?.product??row?.service).toLowerCase()===product&&countryKey(row?.country)===country)
   .map((row:O)=>Date.parse(str(row?.created_at))).filter(Number.isFinite).map((d:number)=>Math.abs(d-created)).filter(Number.isFinite);
  return deltas.length?Math.round(Math.min(...deltas)/1000):null;
 });
 return out({success:true,counts,history:{pages:historyPages,rows:historyRows.length,http_status:historyStatus,
  oldest_created_at:historyDates.length?new Date(historyDates[0]).toISOString():null,
  newest_created_at:historyDates.length?new Date(historyDates[historyDates.length-1]).toISOString():null,
  first_row_keys:historyRows.length?Object.keys(historyRows[0]).slice(0,30):[],
  complete:historyComplete,completion_reason:historyCompletionReason,recovery:recoveryDiagnostics,nearest_service_country_seconds:nearestTimeDifferences},
  airtime,checked_at:new Date().toISOString()});
});