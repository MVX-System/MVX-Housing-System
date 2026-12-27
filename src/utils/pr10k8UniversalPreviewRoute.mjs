/** MVX PR10K.8 — PROD server-side Excel preview ONLY.
 * No batch persistence, commit, migration, or reading writes.
 * Preserve the accepted period-independent classification and XLSX verification.
 */
import {readRawExternalWaterWorksheet} from './pr10k8UniversalOOXML.mjs';
import {parseExternalWaterWorksheet} from './externalWaterXlsxParser.mjs';
import {parsePreviewRequest,classifyServerPreview} from './pr10k8UniversalClassifier.mjs';
import {buildServerPreparePlan} from './pr10k8UniversalPreparePlan.mjs';
import {sha256Bytes,datePolicy,canonicalSourceRows,extractPlanCandidates,
  makePreviewDigest} from './pr10k8UniversalCore.mjs';

const MAX_BODY=8_500_000, MAX_FILE=6_000_000;
const hex=/^[a-f0-9]{64}$/i;
const error=(reason)=>{throw new Error(reason);};
// Dedicated PROD read-only boundary. Existing production bindings and gates
// must match the pinned release policy; there is no broad alias or test origin.
const PROD_WORKER_ORIGIN='https://mvx-housing-api.mvx-system.workers.dev';
const PROD_PAGES_ORIGIN='https://mvx-housing-system.pages.dev';
const MAIN_D1_ID='ebf27bcc-9980-4564-afe9-db14e444220f';
function hostAllowed(ctx){
  try {
    const env=ctx.env;
    return new URL(ctx.request.url).origin===PROD_WORKER_ORIGIN &&
      ctx.request.headers.get('origin')===PROD_PAGES_ORIGIN &&
      String(env.MVX_ENVIRONMENT||'').trim().toLowerCase()==='production' &&
      env.EXTERNAL_WATER_IMPORT_PROD_ENV==='PROD' &&
      env.EXTERNAL_WATER_IMPORT_PROD_DB_ID===MAIN_D1_ID &&
      env.EXTERNAL_WATER_IMPORT_ALLOWED_PROD_HOST===new URL(PROD_WORKER_ORIGIN).hostname &&
      env.EXTERNAL_WATER_IMPORT_PROD_PREVIEW_ENABLED==='true' &&
      env.EXTERNAL_WATER_IMPORT_PROD_PREPARE_ENABLED==='false' &&
      env.EXTERNAL_WATER_IMPORT_PROD_COMMIT_ENABLED==='false' &&
      env.EXTERNAL_WATER_IMPORT_COMMIT_ENABLED==='false';
  }catch{return false;}
}
async function readJson(request){
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))error('EXPECTED_JSON');
  if(Number(request.headers.get('content-length')||0)>MAX_BODY)error('REQUEST_TOO_LARGE');
  if(!request.body?.getReader)error('BODY_REQUIRED');
  const reader=request.body.getReader(), chunks=[];let total=0;
  for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;
    if(total>MAX_BODY){await reader.cancel();error('REQUEST_TOO_LARGE');}chunks.push(value);}
  const bytes=new Uint8Array(total);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{error('INVALID_JSON');}
}
function readBase64(s){
  if(typeof s!=='string'||s.length>Math.ceil(MAX_FILE/3)*4+4||s.length<100||
    s.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))error('XLSX_BASE64_INVALID');
  let binary;try{binary=atob(s);}catch{error('XLSX_BASE64_INVALID');}
  if(binary.length<100||binary.length>MAX_FILE)error('XLSX_SIZE_INVALID');
  return Uint8Array.from(binary,ch=>ch.charCodeAt(0));
}
async function inspectedSource(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||
    !Number.isSafeInteger(raw.period_id)||raw.period_id<=0||
    typeof raw.source_sha256!=='string'||!hex.test(raw.source_sha256)||
    typeof raw.file_name!=='string'||raw.file_name.length>180||
    !/^.{1,175}\.xlsx$/i.test(raw.file_name))error('INVALID_IMPORT_META');
  const bytes=readBase64(raw.xlsx_base64);
  const hash=await sha256Bytes(bytes);
  if(hash!==raw.source_sha256.toLowerCase())error('ORIGINAL_BYTES_DIGEST_MISMATCH');
  const parsed=parseExternalWaterWorksheet(await readRawExternalWaterWorksheet(bytes));
  const rows=canonicalSourceRows(parsed);
  const input=parsePreviewRequest({period_id:raw.period_id,source_sha256:hash,rows});
  return {input,hash,rows};
}
async function authority(db,periodId){
  const period=await db.prepare(`SELECT id,period_year,period_month,status
     FROM water_reporting_periods WHERE id=? LIMIT 1`).bind(periodId).first();
  if(!period||period.status!=='closed')error('REPORTING_PERIOD_MUST_BE_CLOSED');
  const date=datePolicy(period);
  const mr=await db.prepare(`SELECT wm.id AS meter_id,a.number AS apartment_number,
    wm.serial_number,wm.source_slot,wm.type,wm.active FROM water_meters wm
    JOIN apartments a ON a.id=wm.apartment_id`).all();
  // R23.4C.1 authority contract: join trusted period metadata and include
  // legacy readings linked to the preceding period even when reading_date is unusual.
  const [priorYear,priorMonth]=date.previousMonth.split('-').map(Number);
  const rr=await db.prepare(`SELECT r.id,r.meter_id,r.reading_value,r.reading_date,r.reporting_period_id,r.status,
    p.period_year AS reading_period_year,p.period_month AS reading_period_month
    FROM water_meter_readings r
    LEFT JOIN water_reporting_periods p ON p.id=r.reporting_period_id
    WHERE r.reporting_period_id=? OR substr(r.reading_date,1,7) IN (?,?)
      OR (p.period_year=? AND p.period_month=?)`)
      .bind(period.id,date.month,date.previousMonth,priorYear,priorMonth).all();
  if(!Array.isArray(mr?.results)||!Array.isArray(rr?.results))error('D1_READ_ERROR');
  return {period,meters:mr.results,readings:rr.results,date};
}
async function computeFresh(db,actorId,raw){
  const {input,hash,rows}=await inspectedSource(raw);
  const {period,meters,readings,date}=await authority(db,input.period_id);
  // File name corroborates the administrator's reporting month; it is NOT
  // independent proof of the workbook's internal month content.
  const filename=String(raw.file_name).toLowerCase();
  const mm=String(Number(period.period_month)),year=String(Number(period.period_year));
  const monthPattern=new RegExp(`(^|[^0-9])0?${mm}[-_. ]${year}([^0-9]|$)`);
  if(!monthPattern.test(filename))error('FILENAME_REPORTING_MONTH_MISMATCH');
  // One fixed parser + current PROD classifier/registry policy: KEEP/HOLD unchanged.
  const plan=await buildServerPreparePlan({input,period,meters,readings,actorId,
    batchId:crypto.randomUUID()});
  const noCandidates=plan.kind==='NO_APPROVABLE_ITEMS';
  const result=noCandidates?{candidates:[],holds:classifyServerPreview({input,period,meters,readings}).rows
      .map((r,index)=>({...r,source_ordinal:index}))
      .filter(r=>r.status==='HOLD_SOURCE'||r.status==='HOLD_MVX')
      .map(r=>({source_ordinal:r.source_ordinal,source_row:r.source_row,source_slot:r.source_slot,reason:r.reason}))}
    :extractPlanCandidates(plan,rows,period);
  const digest=plan.kind==='NO_APPROVABLE_ITEMS'?'0'.repeat(64):await makePreviewDigest({
    period,source_sha256:hash,preview_sha256:plan.preview_sha256,
    candidates:result.candidates,holds:result.holds});
  return {input,period,date,hash,plan,digest,...result};
}
function displayMilli(milli){return `${Math.floor(milli/1000)}.${String(milli%1000).padStart(3,'0')}`;}
function publicCandidate(c){return {source_ordinal:c.source_ordinal,source_row:c.source_row,source_slot:c.source_slot,
  apartment_number:c.apartment_number,serial_number:c.serial_number,
  previous_m3:displayMilli(c.previous_reading_milli),reading_m3:displayMilli(c.reading_milli),
  consumption_m3:displayMilli(c.reading_milli-c.previous_reading_milli)};}
const safeReply=e=>{const code=String(e?.message||'IMPORT_REJECTED');
  return {ok:false,error:/^[A-Z][A-Z0-9_]{2,100}$/.test(code)?code:'IMPORT_REJECTED',
    write_authorized:false};};
export async function handleUniversalWaterPreview(ctx,Auth){
  if(!hostAllowed(ctx))
    return {ok:false,error:'UNIVERSAL_IMPORT_NOT_ENABLED'};
  const admin=await Auth.requireAdmin(ctx);
  if(!admin)return {ok:false,error:'ADMIN_REQUIRED'};
  if(!ctx.env.DB?.prepare)return {ok:false,error:'D1_UNAVAILABLE'};
  try{
    const raw=await readJson(ctx.request);
    const actorId=Number(admin.user_id);if(!Number.isSafeInteger(actorId)||actorId<=0)error('ACTOR_REQUIRED');
    const fresh=await computeFresh(ctx.env.DB,actorId,raw);
    return {ok:true,period_id:fresh.period.id,reporting_month:fresh.date.month,reading_date:fresh.date.readingDate,
      source_sha256:fresh.hash,preview_digest:fresh.digest,
      candidate_count:fresh.candidates.length,counts:fresh.plan.counts,
      candidates:fresh.candidates.map(publicCandidate),holds:fresh.holds,
      source_positions:fresh.input.rows.length,write_authorized:false,commit_available:false,
      warnings:['CONFIRM_EXCEL_REPORTING_MONTH','EXTERNAL_LINK_CONTENTS_NOT_ATTESTED']};
  }catch(e){return safeReply(e);}
}

// PREVIEW-ONLY: intentionally no Commit, Prepare, Status or migration routes.
export function registerPR10K8PreviewOnlyRoute({Router,Auth}){
  Router.register('POST','/api/admin/universal-water-import/preview',ctx=>handleUniversalWaterPreview(ctx,Auth));
}
