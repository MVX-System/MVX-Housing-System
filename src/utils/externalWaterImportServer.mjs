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
export function parseMilli(raw, {allowExcelFloatArtifact=false}={}) {
  if (raw === '' || raw === null) return {ok:true, milli:null};
  if (typeof raw !== 'string') return {ok:false, reason:'VALUE_NOT_EXACT_SOURCE_TEXT'};
  const s = raw.trim();
  if (!s) return {ok:true,milli:null};
  if (!DECIMAL.test(s)) return {ok:false,reason:'INVALID_DECIMAL'};
  const [integer, fraction=''] = s.replace(',','.').split('.');
  try {
    // Exact decimal arithmetic, never binary floating point. A numerical
    // Excel tail may differ from 0.001 m3 by at most 1e-13 m3. The tail
    // is not silently discarded: the caller must also prove the exact
    // source provenance note EXCESS_PRECISION (see provenance gate below).
    const scale=10n**BigInt(fraction.length);
    const decimalUnits=BigInt(integer)*scale+BigInt(fraction||'0');
    const scaledMilli=decimalUnits*1000n;
    const nearestMilli=(scaledMilli+scale/2n)/scale;
    if(nearestMilli>BigInt(Number.MAX_SAFE_INTEGER))
      return {ok:false,reason:'VALUE_TOO_LARGE'};
    const delta=scaledMilli>=nearestMilli*scale
      ? scaledMilli-nearestMilli*scale : nearestMilli*scale-scaledMilli;
    if(delta===0n) return {ok:true,milli:Number(nearestMilli),normalizedFloatArtifact:false};
    // Only precision residues with at least 13 fractional digits are eligible.
    // 1e-13 m3 is 1e-10 of a milli-unit; no near-0.001 rounding is allowed.
    if(!allowExcelFloatArtifact || fraction.length<13 || delta*10000000000000n>scale*1000n)
      return {ok:false,reason:'EXCESS_PRECISION'};
    return {ok:true,milli:Number(nearestMilli),normalizedFloatArtifact:true};
  } catch {return {ok:false,reason:'INVALID_DECIMAL'};}
}
/** Source-only note is not proof: exact raw decimal is always revalidated.
 * Without this one explicit parser note, parseMilli retains its strict legacy
 * EXCESS_PRECISION rejection. Rounding never applies to other source defects.
 */
export function parseSourceMilli(source) {
  const notes=source?.source_notes;
  const marked=Array.isArray(notes)&&notes.includes('EXCESS_PRECISION');
  return parseMilli(source?.reading_value,{allowExcelFloatArtifact:marked});
}
function periodText(year, month) {return `${year}-${String(month).padStart(2,'0')}`;}
function prevMonth(year, month) {return month===1 ? periodText(year-1,12) : periodText(year,month-1);}
function datePart(v) {return String(v??'').slice(0,7);}
function comparableMeterType(s) {const t=String(s??'').trim().toLowerCase(); return t==='cold'||t==='hot'?t:null;}
function distinctReasons(rows){return [...new Set(rows.map(x=>x.reason))];}
/** R23.4B.4 — The browser XLSX parser correctly annotates every cached
 * formula serial with FORMULA_SERIAL_CACHE_REQUIRES_REVIEW. This single marker
 * is a *provenance indicator*, not a second unrelated source defect. Only
 * the exact marker, only for FORMULA_CACHE, may proceed to the independent
 * unique-active-meter corroboration below. All other notes remain HOLD.
 */
export function isAllowedRegistryReviewProvenance(source, parsedValue=null) {
  const notes=source?.source_notes;
  if(!Array.isArray(notes) || notes.some(x=>typeof x!=='string')) return false;
  // Never allow an imprecise raw value to bypass source-only review by
  // omitting the corresponding client source note. The note alone is also
  // insufficient: exact raw decimal arithmetic must verify the tiny residue.
  const hasPrecision=notes.includes('EXCESS_PRECISION');
  if(hasPrecision !== (parsedValue?.normalizedFloatArtifact===true)) return false;
  const hasFormula=notes.includes('FORMULA_SERIAL_CACHE_REQUIRES_REVIEW');
  if(hasFormula && source?.source_serial_origin!=='FORMULA_CACHE') return false;
  if(new Set(notes).size!==notes.length) return false;
  if(notes.some(x=>x!=='EXCESS_PRECISION' && x!=='FORMULA_SERIAL_CACHE_REQUIRES_REVIEW')) return false;
  // Formula serial must still be corroborated with the complete active
  // registry below. Two distinct, independently revalidated provenance
  // notes are permitted; arbitrary XLSX review markers remain HOLD.
  return true;
}
/** R23.4B.3: formula-cache serials are NOT trusted source data. Permit
 * a registry-backed identity ONLY if the server-loaded complete D1 meter
 * registry proves an exactly unique active apartment+slot+type+serial meter.
 * This function never verifies workbook content and never authorizes writes.
 */
export function isUniqueActiveRegistryFormulaIdentity(source, meters) {
  if (!Array.isArray(meters) || source?.source_serial_origin !== 'FORMULA_CACHE') return false;
  const apt=key(source.apartment_number), serial=key(source.serial_number), slot=key(source.source_slot);
  const type=comparableMeterType(source.type);
  if (!apt || !serial || !SLOT.test(slot) || !type || type !== (slot[0]==='A'?'cold':'hot')) return false;
  const exact=meters.filter(m=>key(m.apartment_number)===apt && key(m.serial_number)===serial);
  if (exact.length!==1) return false; // Historical and inactive collisions fail closed.
  const matched=exact[0];
  if (!Number.isSafeInteger(Number(matched.meter_id)) || Number(matched.meter_id)<=0 ||
      Number(matched.active)!==1 || key(matched.source_slot)!==slot ||
      comparableMeterType(matched.type)!==type) return false;
  // Another active meter assigned to the same apartment+physical slot is a conflict,
  // even when its serial differs from the cached serial.
  const activeSlot=meters.filter(m=>key(m.apartment_number)===apt &&
    key(m.source_slot)===slot && Number(m.active)===1);
  return activeSlot.length===1 && activeSlot[0]===matched;
}
/**
 * R23.4A.3 — Server-authoritative selection of a previous-month reading.
 *
 * D1 period metadata MUST come from a trusted LEFT JOIN with
 * water_reporting_periods, never from XLSX or a browser-supplied field.
 * Only a unique month-end reading is accepted first (R23.2 invariant).
 * If there is no month-end reading, a unique explicitly linked previous
 * reporting-period reading may be accepted, even when its legacy
 * reading_date overlaps another month. Any ambiguity remains HOLD.
 */
function hasPeriodMetadata(row) {
  return row && row.reading_period_year !== undefined &&
    row.reading_period_year !== null &&
    row.reading_period_month !== undefined &&
    row.reading_period_month !== null;
}
function isLinkedToPreviousPeriod(row, prior) {
  if (!hasPeriodMetadata(row)) return false;
  const [year, month] = prior.split('-').map(Number);
  return Number.isSafeInteger(Number(row.reporting_period_id)) &&
    Number(row.reporting_period_id) > 0 &&
    Number(row.reading_period_year) === year &&
    Number(row.reading_period_month) === month;
}
/** Include only relevant active records; unknown legacy period metadata falls
 * back to date membership. Any other period with a date in the previous
 * calendar month is retained to detect conflicts rather than hidden.
 */
export function collectPreviousMonthReadings(history, prior) {
  if (!Array.isArray(history) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(prior))
    throw new TypeError('INVALID_PREVIOUS_MONTH_INPUT');
  return history.filter(row => row.status === 'active' &&
    (datePart(row.reading_date) === prior || isLinkedToPreviousPeriod(row,prior)));
}
export function selectPreviousMonthReading(previous, prior) {
  if (!Array.isArray(previous) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(prior))
    throw new TypeError('INVALID_PREVIOUS_MONTH_INPUT');
  if (previous.length === 0) return {ambiguous:false, row:null};
  // Refuse an explicitly mislinked one-reading history even though its date matches.
  if (previous.length === 1) {
    const only=previous[0];
    return hasPeriodMetadata(only) && !isLinkedToPreviousPeriod(only,prior)
      ? {ambiguous:true,row:null} : {ambiguous:false,row:only};
  }
  const [year, month] = prior.split('-').map(Number);
  const monthEnd = `${prior}-${String(new Date(Date.UTC(year,month,0)).getUTCDate()).padStart(2,'0')}`;
  const finalRows=previous.filter(r=>String(r.reading_date??'').slice(0,10)===monthEnd);
  if (finalRows.length === 1) {
    const chosen=finalRows[0];
    return hasPeriodMetadata(chosen) && !isLinkedToPreviousPeriod(chosen,prior)
      ? {ambiguous:true,row:null} : {ambiguous:false,row:chosen};
  }
  if (finalRows.length > 1) return {ambiguous:true,row:null};
  const linked=previous.filter(r=>isLinkedToPreviousPeriod(r,prior));
  return linked.length===1 ? {ambiguous:false,row:linked[0]} : {ambiguous:true,row:null};
}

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
    const val = parseSourceMilli(r);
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
    const v = parseSourceMilli(r); let d;
    const slot=key(r.source_slot), serial=key(r.serial_number), apt=key(r.apartment_number);
    const type=comparableMeterType(r.type);
    const reasons = r.source_notes;
    if(v.ok&&v.milli===null) d=Array.isArray(reasons)&&reasons.length ? fail('SOURCE_REQUIRES_REVIEW') : {decision:'SKIP_BLANK',reason:'BLANK',approved:false};
    else if(!v.ok) d=fail(v.reason);
    else if(!apt||!serial||!SLOT.test(slot)||!type||type!==(slot[0]==='A'?'cold':'hot')) d=fail('INVALID_SOURCE_IDENTITY');
    else if(!['TEXT','NUMBER','FORMULA_CACHE'].includes(r.source_serial_origin)) d=fail('UNTRUSTED_SERIAL_ORIGIN');
    else if(!isAllowedRegistryReviewProvenance(r,v)) d=fail('SOURCE_REQUIRES_REVIEW');
    else if(duplicates.get(`i:${apt}\u0000${serial}`)>1||duplicates.get(`s:${apt}\u0000${slot}`)>1) d=fail('DUPLICATE_SOURCE_IDENTITY_OR_SLOT');
    // Fail closed on any formula-cache serial not independently corroborated
    // against the server's complete active meter registry. Other hold categories
    // (bad precision, invalid source, notes and duplicates) take priority.
    else if(r.source_serial_origin==='FORMULA_CACHE' &&
      !isUniqueActiveRegistryFormulaIdentity(r,meters)) d=fail('UNTRUSTED_SERIAL_ORIGIN');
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
          const previous=collectPreviousMonthReadings(history,prior);
          const selectedPrevious=selectPreviousMonthReading(previous,prior);
          const prev=selectedPrevious.row&&Number.isSafeInteger(selectedPrevious.row.reading_value)
            ? selectedPrevious.row.reading_value:null;
          if(selectedPrevious.ambiguous) d={decision:'HOLD_MVX',reason:'AMBIGUOUS_PREVIOUS_READINGS',approved:false};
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
    // Period metadata is trusted only when obtained from the D1 reporting-period table.
    // Include previous-period-linked legacy records even if their reading_date is misdated.
    const [priorYear,priorMonth]=prior.split('-').map(Number);
    const rr=await ctx.env.DB.prepare(`SELECT r.meter_id,r.reading_value,r.reading_date,r.reporting_period_id,r.status,
      p.period_year AS reading_period_year,p.period_month AS reading_period_month
      FROM water_meter_readings r
      LEFT JOIN water_reporting_periods p ON p.id=r.reporting_period_id
      WHERE r.reporting_period_id=? OR substr(r.reading_date,1,7) IN (?,?)
        OR (p.period_year=? AND p.period_month=?)`)
      .bind(period.id,ym,prior,priorYear,priorMonth).all();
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
