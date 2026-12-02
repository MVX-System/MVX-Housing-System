/** PR-10K.8B5C / TEST-only - server-authoritative READ-ONLY preview.
 * Does not persist batches; commit deliberately fails closed until B5D/E.
 * Explicitly separate from public/resident water routes.
 */
import { assessServerRow } from './externalWaterImportPolicy.mjs';
import { handleExternalWaterImportCommit } from './externalWaterImportCommitRoute.mjs';

/** Fail-closed PROD host and main D1 binding policy; no runtime flags in package. */
export function isAuthorizedProdImportHost(ctx){
  const env=ctx?.env;
  if(env?.EXTERNAL_WATER_IMPORT_PROD_ENV!=='PROD' ||
     env?.EXTERNAL_WATER_IMPORT_PROD_DB_ID!=='ebf27bcc-9980-4564-afe9-db14e444220f')return false;
  const allowed=env?.EXTERNAL_WATER_IMPORT_ALLOWED_PROD_HOST;
  if(typeof allowed!=='string'||allowed.length<8 ||
     !/^[a-z0-9.-]+$/.test(allowed) ||
     allowed.includes('test') || allowed.includes('demo') ||
     allowed==='localhost' || allowed==='127.0.0.1')return false;
  try {return new URL(ctx.request.url).hostname===allowed;}catch{return false;}
}

const MAX_BODY_BYTES = 512 * 1024;
const MAX_ROWS = 1000;
const key = v => String(v ?? '').trim().toUpperCase();
const own = (x, p) => Object.prototype.hasOwnProperty.call(x, p);
const SLOT = /^(A|K)[123]$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const DECIMAL = /^\d+(?:[.,]\d+)?$/;
function fail(reason) { return {decision:'HOLD_SOURCE', reason, approved:false}; }

/** No JS floating-point conversion is allowed, including for zero. */
export function parseMilli(raw) {
  if (raw === '' || raw === null) return {ok:true, milli:null};
  if (typeof raw !== 'string') return {ok:false, reason:'VALUE_NOT_EXACT_SOURCE_TEXT'};
  const s = raw.trim();
  if (!s) return {ok:true,milli:null};
  if (!DECIMAL.test(s)) return {ok:false,reason:'INVALID_DECIMAL'};
  const [integer, fraction=''] = s.replace(',','.').split('.');
  if (fraction.slice(3).replace(/0/g,'').length) return {ok:false,reason:'EXCESS_PRECISION'};
  try {
    const milli = BigInt(integer)*1000n + BigInt((fraction.slice(0,3)+'000').slice(0,3));
    if(milli>BigInt(Number.MAX_SAFE_INTEGER)) return {ok:false,reason:'VALUE_TOO_LARGE'};
    return {ok:true,milli:Number(milli)};
  } catch {return {ok:false,reason:'INVALID_DECIMAL'};}
}
function periodText(year, month) {return `${year}-${String(month).padStart(2,'0')}`;}
function prevMonth(year, month) {return month===1 ? periodText(year-1,12) : periodText(year,month-1);}
function datePart(v) {return String(v??'').slice(0,7);}
function comparableMeterType(s) {const t=String(s??'').trim().toLowerCase(); return t==='cold'||t==='hot'?t:null;}
function distinctReasons(rows){return [...new Set(rows.map(x=>x.reason))];}

/** Pure function, safe to test with synthetic values. Authority arrays must come only from D1. */
export function classifyServerPreview({input,period,meters,readings}) {
  if (!period || !['closed'].includes(period.status) || !Number.isSafeInteger(Number(period.id)))
    throw new Error('PERIOD_NOT_CLOSED');
  if (!Array.isArray(meters)||!Array.isArray(readings)) throw new TypeError('INVALID_AUTHORITY');
  const ym=periodText(period.period_year,period.period_month);
  const prior=prevMonth(period.period_year,period.period_month);
  const sourceRows=input.rows;
  const matches = new Map(), duplicateIdentity=new Set(), duplicates=new Map();
  // Include inactive and historical meters in lookup so that replacements are never guessed.
  for(const m of meters){
    const id=`${key(m.apartment_number)}\u0000${key(m.serial_number)}`;
    const list=matches.get(id)||[]; list.push(m); matches.set(id,list);
  }
  const positionSeen = new Set();
  for(const r of sourceRows){
    if(!Number.isInteger(r.source_row)||r.source_row<1) throw new Error('INVALID_SOURCE_ROW');
    const posKey=`${r.source_row}:${key(r.source_slot)}`;
    if(positionSeen.has(posKey)) throw new Error('DUPLICATE_SOURCE_POSITION');
    positionSeen.add(posKey);
    const val = parseMilli(r.reading_value);
    if(val.ok && val.milli===null) continue;
    for(const dk of [`i:${key(r.apartment_number)}\u0000${key(r.serial_number)}`, `s:${key(r.apartment_number)}\u0000${key(r.source_slot)}`]){
      duplicates.set(dk,(duplicates.get(dk)||0)+1);
    }
  }
  const byMeter = new Map();
  for(const r of readings){
    const id = Number(r.meter_id);
    const list = byMeter.get(id)||[]; list.push(r); byMeter.set(id,list);
  }
  const output=[]; const counts={SKIP_BLANK:0,HOLD_SOURCE:0,HOLD_MVX:0,KEEP_MVX:0,SAME_VALUE:0,MATCHED_PENDING_POLICY:0};
  for(const r of sourceRows){
    const v = parseMilli(r.reading_value); let d;
    const slot=key(r.source_slot), serial=key(r.serial_number), apt=key(r.apartment_number);
    const type=comparableMeterType(r.type);
    const reasons = r.source_notes;
    if(v.ok&&v.milli===null) d=Array.isArray(reasons)&&reasons.length ? fail('SOURCE_REQUIRES_REVIEW') : {decision:'SKIP_BLANK',reason:'BLANK',approved:false};
    else if(!v.ok) d=fail(v.reason);
    else if(!apt||!serial||!SLOT.test(slot)||!type||type!==(slot[0]==='A'?'cold':'hot')) d=fail('INVALID_SOURCE_IDENTITY');
    else if(!['TEXT','NUMBER'].includes(r.source_serial_origin)) d=fail('UNTRUSTED_SERIAL_ORIGIN');
    else if(!Array.isArray(reasons)||reasons.some(x=>typeof x!=='string')||reasons.length) d=fail('SOURCE_REQUIRES_REVIEW');
    else if(duplicates.get(`i:${apt}\u0000${serial}`)>1||duplicates.get(`s:${apt}\u0000${slot}`)>1) d=fail('DUPLICATE_SOURCE_IDENTITY_OR_SLOT');
    else {
      const group=matches.get(`${apt}\u0000${serial}`)||[];
      if(group.length!==1) d={decision:'HOLD_MVX',reason:group.length?'AMBIGUOUS_METER_IDENTITY':'METER_NOT_FOUND',approved:false};
      else {
        const m=group[0];
        if(key(m.source_slot)!==slot||comparableMeterType(m.type)!==type) d={decision:'HOLD_MVX',reason:'METER_SLOT_OR_TYPE_MISMATCH',approved:false};
        else {
          const history=byMeter.get(Number(m.meter_id))||[];
          // Reject collisions regardless of 'active' status, including legacy records.
          const current=history.filter(x=>Number(x.reporting_period_id)===Number(period.id)||datePart(x.reading_date)===ym);
          const previous=history.filter(x=>datePart(x.reading_date)===prior && x.status==='active');
          const prev=previous.length===1&&Number.isSafeInteger(previous[0].reading_value)?previous[0].reading_value:null;
          if(previous.length>1) d={decision:'HOLD_MVX',reason:'AMBIGUOUS_PREVIOUS_READINGS',approved:false};
          else {
            const assessed=assessServerRow({source:{apartment_number:apt,serial_number:serial,source_slot:slot,type,reading_milli:v.milli},
              meter:{apartment_number:m.apartment_number,serial_number:m.serial_number,source_slot:m.source_slot,type:m.type,active:m.active},
              period,existing:current,previous:prev});
            if(assessed.decision==='HOLD') d={...assessed,decision:'HOLD_MVX'};
            else if(assessed.decision==='PENDING_ADMIN_APPROVAL') d={...assessed,decision:'MATCHED_PENDING_POLICY'};
            else d=assessed;
          }
        }
      }
    }
    counts[d.decision]++;
    // Privacy by design: return source ordinal and decision only; not individual meter/readings.
    output.push({source_row:r.source_row,source_slot:slot,status:d.decision,reason:d.reason});
  }
  return {previewOnly:true,writeAuthorized:false,period_id:Number(period.id),counts,rows:output,
    reasonCodes:distinctReasons(output),serverRevalidated:true,commitAvailable:false};
}

export function parsePreviewRequest(body) {
  if(!body || typeof body!=='object'||Array.isArray(body)) throw new Error('INVALID_BODY');
  const period_id=Number(body.period_id);
  if(!Number.isSafeInteger(period_id)||period_id<=0) throw new Error('INVALID_PERIOD_ID');
  if(typeof body.source_sha256!=='string'||!SHA256.test(body.source_sha256)) throw new Error('INVALID_SOURCE_HASH');
  if(!Array.isArray(body.rows)||body.rows.length<1||body.rows.length>MAX_ROWS) throw new Error('INVALID_ROW_COUNT');
  for(const r of body.rows){
    if(!r||typeof r!=='object'||Array.isArray(r)||
      !Number.isSafeInteger(r.source_row)||r.source_row<=0||
      ['apartment_number','serial_number','source_slot','type'].some(k=>typeof r[k]!=='string'||r[k].length>128)||
      !(typeof r.reading_value==='string'||r.reading_value===null)||
      (typeof r.reading_value==='string'&&r.reading_value.length>64)||
      !Array.isArray(r.source_notes)||r.source_notes.length>16||r.source_notes.some(x=>typeof x!=='string'||x.length>128)||
      typeof r.source_serial_origin!=='string'||r.source_serial_origin.length>32) throw new Error('INVALID_SOURCE_ROW');
  }
  return {period_id, source_sha256:body.source_sha256.toLowerCase(),rows:body.rows};
}

const isExactTestApi = isAuthorizedProdImportHost;
async function readJsonLimited(request){
  if((Number(request.headers.get('content-length'))||0)>MAX_BODY_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
  let text;
  if(request.body?.getReader){
    const reader=request.body.getReader(),chunks=[];let total=0;
    while(true){const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>MAX_BODY_BYTES){await reader.cancel().catch(()=>{});throw new Error('PAYLOAD_TOO_LARGE');}
      chunks.push(value);
    }
    const joined=new Uint8Array(total);let offset=0;
    for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.byteLength;}
    text=new TextDecoder('utf-8',{fatal:true}).decode(joined);
  } else {
    text=await request.text();
    if(new TextEncoder().encode(text).byteLength>MAX_BODY_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
  }
  try{return JSON.parse(text);}catch{throw new Error('INVALID_JSON');}
}
export async function handleExternalPreview(ctx,Auth){
  const admin=await Auth.requireAdmin(ctx);
  if(!admin) return {error:'forbidden'};
  // Prevent use on PROD/DEMO even if code accidentally copied there.
  if(!isExactTestApi(ctx)) return {error:'prod_api_only'};
  if(!ctx.env?.DB) return {error:'main_db_unavailable'};
  let input;
  try{input=parsePreviewRequest(await readJsonLimited(ctx.request));}
  catch(e){return {ok:false,error:e.message||'invalid_request'};}
  try{
    const period=await ctx.env.DB.prepare(`SELECT id,period_year,period_month,status FROM water_reporting_periods WHERE id=? LIMIT 1`)
      .bind(input.period_id).first();
    if(!period||period.status!=='closed')return {ok:false,error:'period_not_closed'};
    const ym=periodText(period.period_year,period.period_month),prior=prevMonth(period.period_year,period.period_month);
    const mr=await ctx.env.DB.prepare(`SELECT wm.id AS meter_id,a.number AS apartment_number,wm.serial_number,wm.source_slot,wm.type,wm.active FROM water_meters wm JOIN apartments a ON a.id=wm.apartment_id`).all();
    const rr=await ctx.env.DB.prepare(`SELECT meter_id,reading_value,reading_date,reporting_period_id,status FROM water_meter_readings WHERE reporting_period_id=? OR substr(reading_date,1,7) IN (?,?)`).bind(period.id,ym,prior).all();
    let data;
    try{data=classifyServerPreview({input,period,meters:mr.results||[],readings:rr.results||[]});}
    catch{return {ok:false,error:'source_validation_failed'};}
    return {ok:true,...data};
  }catch{return {ok:false,error:'authority_unavailable'};}
}
/** PR-10K.8B5E.13E.13 — TEST pilot route wiring only.
 * Live authority STILL requires EXTERNAL_WATER_IMPORT_COMMIT_ENABLED='true'
 * on exact TEST Worker; env.test has no such opt-in. No write permission in this release.
 * A second hard cap in the handler accepts only the 2-row October synthetic pilot.
 */
export const EXTERNAL_COMMIT_ROUTE_APPROVED = true;
export async function handleExternalCommit(ctx,Auth){
  // First gate: absolutely no authentication or D1 access while release is disabled.
  if (EXTERNAL_COMMIT_ROUTE_APPROVED !== true)
    return {ok:false,error:'external_import_commit_not_enabled',writeAuthorized:false};
  // Second gate: strict TEST hostname, env flag, Admin and D1 assertions in the handler.
  return handleExternalWaterImportCommit(ctx,Auth);
}
export function registerExternalWaterImportRoutes({Router,Auth}){
  Router.register('POST','/api/admin/external-water-import/preview',ctx=>handleExternalPreview(ctx,Auth));
  Router.register('POST','/api/admin/external-water-import/commit',ctx=>handleExternalCommit(ctx,Auth));
}
