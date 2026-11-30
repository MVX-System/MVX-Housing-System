/** PR-10K.8B5E.13E.2 — TEST-only authenticated READ-ONLY admin review.
 * Expects original in-browser synthetic rows + opaque batch ID; never trusts client decisions.
 * No write SQL, batch/run, mutation or Commit registration in this module.
 */
import {B5C_TEST_API_HOST,parsePreviewRequest} from './externalWaterImportServer.mjs';
import {buildAdministratorCommitReview} from './externalWaterImportAdminReview.mjs';

const MAX_BYTES=512*1024;
const UUID=/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const reject=code=>{throw new Error(code);};
function isTest(ctx){try{return new URL(ctx.request.url).hostname===B5C_TEST_API_HOST;}catch{return false;}}
async function readLimitedJson(request){
  if(Number(request?.headers?.get('content-length')||0)>MAX_BYTES)reject('PAYLOAD_TOO_LARGE');
  if(!request?.body?.getReader)reject('INVALID_BODY');
  const reader=request.body.getReader(),parts=[];let total=0;
  for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;
    if(total>MAX_BYTES){await reader.cancel().catch(()=>{});reject('PAYLOAD_TOO_LARGE');}
    parts.push(value);
  }
  const joined=new Uint8Array(total);let at=0;
  for(const p of parts){joined.set(p,at);at+=p.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(joined));}
  catch{reject('INVALID_JSON');}
}
function validateRequest(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||
    Object.keys(raw).sort().join(',')!=='batch_id,source'||
    typeof raw.batch_id!=='string'||!UUID.test(raw.batch_id))reject('INVALID_REVIEW_REQUEST');
  return {batch_id:raw.batch_id.toLowerCase(),source:parsePreviewRequest(raw.source)};
}
export async function handleExternalAdminReview(ctx,Auth){
  const admin=await Auth.requireAdmin(ctx);
  if(!admin)return {ok:false,error:'forbidden',writeAuthorized:false};
  if(!isTest(ctx))return {ok:false,error:'test_api_only',writeAuthorized:false};
  const actorId=Number(admin.user_id);
  if(!Number.isSafeInteger(actorId)||actorId<=0)return {ok:false,error:'verified_admin_identity_missing',writeAuthorized:false};
  const db=ctx.env?.DB;
  if(!db?.prepare)return {ok:false,error:'authority_unavailable',writeAuthorized:false};
  let input;
  try{input=validateRequest(await readLimitedJson(ctx.request));}
  catch{return {ok:false,error:'invalid_request',writeAuthorized:false};}
  try{
    const batch=await db.prepare(`SELECT batch_id,reporting_period_id,initiated_by,source_sha256,preview_sha256,status,source_positions,created_at
      FROM water_external_import_batches WHERE batch_id=? LIMIT 1`).bind(input.batch_id).first();
    if(!batch||batch.status!=='prepared'||Number(batch.initiated_by)!==actorId||
       String(batch.source_sha256).toLowerCase()!==input.source.source_sha256||
       Number(batch.reporting_period_id)!==input.source.period_id)
      return {ok:false,error:'review_unavailable',writeAuthorized:false};
    const period=await db.prepare(`SELECT id,period_year,period_month,status
      FROM water_reporting_periods WHERE id=? LIMIT 1`).bind(batch.reporting_period_id).first();
    if(!period||period.status!=='closed')return {ok:false,error:'review_unavailable',writeAuthorized:false};
    const itemsR=await db.prepare(`SELECT source_ordinal,meter_id,reading_milli,state,reason_code,previous_reading_id,previous_reading_milli
      FROM water_external_import_items WHERE batch_id=? ORDER BY source_ordinal`).bind(input.batch_id).all();
    const metersR=await db.prepare(`SELECT wm.id AS meter_id,a.number AS apartment_number,wm.serial_number,wm.source_slot,wm.type,wm.active
      FROM water_meters wm JOIN apartments a ON a.id=wm.apartment_id`).all();
    const ym=`${period.period_year}-${String(period.period_month).padStart(2,'0')}`;
    const py=period.period_month===1?period.period_year-1:period.period_year;
    const pm=period.period_month===1?12:period.period_month-1;
    const previous=`${py}-${String(pm).padStart(2,'0')}`;
    const readingsR=await db.prepare(`SELECT id,meter_id,reading_value,reading_date,reporting_period_id,status
      FROM water_meter_readings WHERE reporting_period_id=? OR substr(reading_date,1,7) IN (?,?)`)
      .bind(period.id,ym,previous).all();
    if(!Array.isArray(itemsR?.results)||!Array.isArray(metersR?.results)||!Array.isArray(readingsR?.results))
      return {ok:false,error:'authority_unavailable',writeAuthorized:false};
    const review=await buildAdministratorCommitReview({source:input.source,batch,items:itemsR.results,
      period,meters:metersR.results,readings:readingsR.results,actorId,nowIso:new Date().toISOString()});
    return {ok:true,review,writeAuthorized:false,commitAvailable:false};
  }catch{return {ok:false,error:'review_unavailable',writeAuthorized:false};}
}
export function registerExternalWaterImportAdminReviewRoute({Router,Auth}){
  Router.register('POST','/api/admin/external-water-import/review',ctx=>handleExternalAdminReview(ctx,Auth));
}
