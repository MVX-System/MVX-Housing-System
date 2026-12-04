/** PR-10K.8B5E.3: TEST-only prepare route candidate.
 * Saves audit-only prepared batches, NEVER water_meter_readings.
 * B5E.10: fetches reading IDs required for trusted prior-month snapshot.
 * This file is for isolated staging and is not deployed by the included runner.
 */
import { B5C_TEST_API_HOST, parsePreviewRequest } from './externalWaterImportServer.mjs';
import { buildServerPreparePlan, executeServerPreparePlan } from './externalWaterImportPrepareBatch.mjs';
import {verifyPrepareSourceBinding} from './externalWaterSourceBinding.mjs';

const LIMIT=512*1024;
function testHost(ctx){try{return new URL(ctx.request.url).hostname===B5C_TEST_API_HOST;}catch{return false;}}
async function limitedJson(request){
  if(Number(request.headers.get('content-length')||0)>LIMIT)throw new Error('PAYLOAD_TOO_LARGE');
  if(!request.body)throw new Error('INVALID_BODY');
  const reader=request.body.getReader();let size=0;const parts=[];
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
    if(size>LIMIT){await reader.cancel().catch(()=>{});throw new Error('PAYLOAD_TOO_LARGE');}
    parts.push(value);}
  const bytes=new Uint8Array(size);let i=0;for(const part of parts){bytes.set(part,i);i+=part.length;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new Error('INVALID_JSON');}
}
function statusOnly(plan, saved){return {ok:true,prepared:!!saved,writeAuthorized:false,
  commitAvailable:false,batch_id:plan.batch_id,preview_sha256:plan.preview_sha256,
  candidate_count:plan.candidate_ordinals.length,source_positions:plan.source_positions,
  counts:plan.counts};}
export async function handleExternalPrepare(ctx,Auth){
  const admin=await Auth.requireAdmin(ctx);
  if(!admin)return {ok:false,error:'forbidden'};
  if(!testHost(ctx))return {ok:false,error:'test_api_only'};
  const actorId=Number(admin.user_id);
  if(!Number.isSafeInteger(actorId)||actorId<=0)return {ok:false,error:'verified_admin_identity_missing'};
  if(!ctx.env?.DB?.prepare||!ctx.env?.DB?.batch)return {ok:false,error:'authority_unavailable'};
  let input,sourceBindingToken;
  try{
    const raw=await limitedJson(ctx.request);
    if(!raw||typeof raw.source_binding_token!=='string'||raw.source_binding_token.length>2400)
      throw new Error('SOURCE_BINDING_REQUIRED');
    sourceBindingToken=raw.source_binding_token;
    input=parsePreviewRequest(raw);
  }
  catch{return {ok:false,error:'invalid_request'};}
  try{
    const db=ctx.env.DB;
    const period=await db.prepare('SELECT id, period_year, period_month, status FROM water_reporting_periods WHERE id=? LIMIT 1').bind(input.period_id).first();
    if(!period||period.status!=='closed')return {ok:false,error:'period_not_closed'};
    // R22 hard requirement: a matching server-signed original XLSX is necessary.
    // No attested reporting-month content exists yet; intentionally fail before D1.batch.
    try{
      await verifyPrepareSourceBinding({secret:ctx.env?.EXTERNAL_WATER_SOURCE_BINDING_SECRET,
        token:sourceBindingToken,actorId,period,input});
    }catch{return {ok:false,error:'source_binding_or_period_unverified',writeAuthorized:false,commitAvailable:false};}
    const ym=`${period.period_year}-${String(period.period_month).padStart(2,'0')}`;
    const py=Number(period.period_month)===1?Number(period.period_year)-1:Number(period.period_year);
    const pm=Number(period.period_month)===1?12:Number(period.period_month)-1;
    const prev=`${py}-${String(pm).padStart(2,'0')}`;
    const metersResult=await db.prepare('SELECT wm.id AS meter_id, a.number AS apartment_number, wm.serial_number, wm.source_slot, wm.type, wm.active FROM water_meters wm JOIN apartments a ON a.id=wm.apartment_id').all();
    const readingsResult=await db.prepare('SELECT id, meter_id, reading_value, reading_date, reporting_period_id, status FROM water_meter_readings WHERE reporting_period_id=? OR substr(reading_date,1,7) IN (?,?)').bind(period.id,ym,prev).all();
    const batchId=crypto.randomUUID();
    const plan=await buildServerPreparePlan({input,period,meters:metersResult.results||[],readings:readingsResult.results||[],actorId,batchId});
    if(plan.kind==='NO_APPROVABLE_ITEMS')return {ok:true,prepared:false,writeAuthorized:false,commitAvailable:false,counts:plan.counts,candidate_count:0};
    // Atomic audit-only writes. No meter readings may be inserted by this module.
    await executeServerPreparePlan(db,plan);
    return statusOnly(plan,true);
  }catch{return {ok:false,error:'prepare_unavailable',writeAuthorized:false};}
}
export function registerExternalWaterImportPrepareRoute({Router,Auth}){
  Router.register('POST','/api/admin/external-water-import/prepare',ctx=>handleExternalPrepare(ctx,Auth));
}
