/** PR-10K.TEST-R22 — TEST-only cryptographic binding of verified XLSX source.
 * It proves file/rows/actor/period continuity, NOT month content or external workbooks.
 * No D1 writes, no allowance to Prepare/Commit, never logs token or source data.
 */
const HEX=/^[0-9a-f]{64}$/;
const TEXT=new TextEncoder();
const SCOPE='test_xlsx_source_binding_v1';
const MAX_AGE_MS=8*60*1000;
const fail=(code)=>{const e=new Error(code);e.code=code;throw e;};
const positive=v=>Number.isSafeInteger(v)&&v>0;
const hex=bytes=>[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
export const digestHex=async(data)=>hex(new Uint8Array(await crypto.subtle.digest('SHA-256',data instanceof Uint8Array?data:TEXT.encode(data))));
function b64url(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/g,'');}
function fromB64url(s){
  if(typeof s!=='string'||s.length>2000||!/^[A-Za-z0-9_-]+$/.test(s)||s.length%4===1)fail('INVALID_BINDING_ENCODING');
  let t;try{t=atob(s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4));}
  catch{fail('INVALID_BINDING_ENCODING');}
  const b=Uint8Array.from(t,c=>c.charCodeAt(0));
  if(b64url(b)!==s)fail('NON_CANONICAL_BINDING');
  return b;
}
function secretBytes(secret){
  // Secret must be provided as TEST Worker secret, never placed into wrangler.jsonc.
  if(typeof secret!=='string'||!/^([A-Za-z0-9_-]{43,128})$/.test(secret))fail('SOURCE_BINDING_SECRET_MISSING_OR_WEAK');
  const bytes=fromB64url(secret);
  if(bytes.length<32||bytes.length>96)fail('SOURCE_BINDING_SECRET_MISSING_OR_WEAK');
  return bytes;
}
async function keyFor(secret,usage){return crypto.subtle.importKey('raw',secretBytes(secret),{name:'HMAC',hash:'SHA-256'},false,[usage]);}
function ensurePeriod(period){
  if(!period||!positive(Number(period.id))||period.status!=='closed'||
    !Number.isSafeInteger(Number(period.period_year))||Number(period.period_year)<2020||Number(period.period_year)>2100||
    !Number.isSafeInteger(Number(period.period_month))||Number(period.period_month)<1||Number(period.period_month)>12)
    fail('INVALID_BINDING_PERIOD');
}
function ensureSource(source){
  if(!source||!positive(source.period_id)||typeof source.source_sha256!=='string'||
    !HEX.test(source.source_sha256)||typeof source.source_rows_sha256!=='string'||!HEX.test(source.source_rows_sha256))
    fail('INVALID_BINDING_SOURCE');
}
function nowMs(now){if(!Number.isSafeInteger(now)||now<0)fail('INVALID_CLOCK');return now;}
export async function issueSourceBinding({secret,actorId,period,source,now=Date.now()}){
  if(!positive(actorId))fail('INVALID_BINDING_ACTOR');
  ensurePeriod(period);ensureSource(source);nowMs(now);
  if(source.period_id!==Number(period.id))fail('BINDING_PERIOD_MISMATCH');
  const p={v:1,scope:SCOPE,actor:actorId,period_id:Number(period.id),period_year:Number(period.period_year),
    period_month:Number(period.period_month),sha:source.source_sha256,rows_sha:source.source_rows_sha256,
    iat:now,exp:now+MAX_AGE_MS,period_content_verified:false};
  const data=b64url(TEXT.encode(JSON.stringify(p)));
  const mac=await crypto.subtle.sign('HMAC',await keyFor(secret,'sign'),TEXT.encode('v1.'+data));
  return 'v1.'+data+'.'+b64url(new Uint8Array(mac));
}
export async function verifySourceBinding({secret,token,actorId,period,source,now=Date.now()}){
  if(!positive(actorId))fail('INVALID_BINDING_ACTOR');
  ensurePeriod(period);ensureSource(source);nowMs(now);
  if(typeof token!=='string'||token.length>2400)fail('INVALID_BINDING_TOKEN');
  const parts=token.split('.');
  if(parts.length!==3||parts[0]!=='v1')fail('INVALID_BINDING_TOKEN');
  const payloadBytes=fromB64url(parts[1]),sig=fromB64url(parts[2]);
  if(sig.length!==32||payloadBytes.length>900)fail('INVALID_BINDING_TOKEN');
  const valid=await crypto.subtle.verify('HMAC',await keyFor(secret,'verify'),sig,TEXT.encode('v1.'+parts[1]));
  if(!valid)fail('SOURCE_BINDING_SIGNATURE_INVALID');
  let p;try{p=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(payloadBytes));}catch{fail('INVALID_BINDING_PAYLOAD');}
  const expected=['actor','exp','iat','period_content_verified','period_id','period_month','period_year','rows_sha','scope','sha','v'];
  if(!p||Array.isArray(p)||typeof p!=='object'||Object.keys(p).sort().join(',')!==expected.sort().join(',')||
    p.v!==1||p.scope!==SCOPE||p.period_content_verified!==false||p.actor!==actorId||
    p.period_id!==Number(period.id)||p.period_year!==Number(period.period_year)||p.period_month!==Number(period.period_month)||
    p.sha!==source.source_sha256||p.rows_sha!==source.source_rows_sha256)
    fail('SOURCE_BINDING_CONTEXT_MISMATCH');
  if(!Number.isSafeInteger(p.iat)||!Number.isSafeInteger(p.exp)||p.exp-p.iat!==MAX_AGE_MS||
    p.iat>now+5_000||p.exp<=now||now-p.iat>MAX_AGE_MS+5_000)fail('SOURCE_BINDING_EXPIRED_OR_INVALID');
  return Object.freeze({bound:true,sourceFileIndependentlyBound:true,periodContentIndependentlyVerified:false,
    externalWorkbookContentVerified:false,writeAuthorized:false,prepareAvailable:false,commitAvailable:false,holdReleaseCount:0});
}
export async function verifyPrepareSourceBinding({secret,token,actorId,period,input,now=Date.now()}){
  if(!input||!Array.isArray(input.rows)||!input.rows.length||input.rows.length>1000)fail('INVALID_PREPARE_ROWS');
  const digest=await digestHex(JSON.stringify(input.rows));
  const r=await verifySourceBinding({secret,token,actorId,period,
    source:{period_id:input.period_id,source_sha256:input.source_sha256,source_rows_sha256:digest},now});
  // R22 cannot establish the reporting month from the synthetic XLSX.
  // Independent period verification MUST be implemented before Prepare can write audit rows.
  if(!r.periodContentIndependentlyVerified)fail('PERIOD_CONTENT_NOT_INDEPENDENTLY_VERIFIED');
  return r;
}
