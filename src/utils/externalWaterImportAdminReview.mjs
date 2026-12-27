/** PR-10K.8B5E.13E.1. Pure administrator review from trusted D1 authority.
 * NOT a live route. No read/write D1 calls, no upload, no browser trust.
 * Prepared items / meters / readings / period / actor must be authenticated D1 data.
 */
import {buildServerPreparePlan} from './externalWaterImportPrepareBatch.mjs';
import {parsePreviewRequest,selectPreviousMonthReading,collectPreviousMonthReadings,isUniqueActiveRegistryFormulaIdentity} from './externalWaterImportServer.mjs';
import {externalExcelReadingDateFromPeriod} from './externalWaterImportMonthEndPolicy.mjs';

const positive=v=>Number.isSafeInteger(v)&&v>0;
const nonnegative=v=>Number.isSafeInteger(v)&&v>=0;
const reject=code=>{throw new Error(code);};
const upper=v=>String(v??'').trim().toUpperCase();
function formatted(milli){
  if(!nonnegative(milli))reject('INVALID_MILLI');
  return `${Math.floor(milli/1000)}.${String(milli%1000).padStart(3,'0')}`;
}
function utcTime(value){
  if(typeof value!=='string')reject('INVALID_TIMESTAMP');
  const normalized=/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)?value.replace(' ','T')+'Z':value;
  const t=Date.parse(normalized);if(!Number.isFinite(t))reject('INVALID_TIMESTAMP');return t;
}
function previousMonth(period){
  const year=Number(period.period_year),month=Number(period.period_month);
  return month===1?`${year-1}-12`:`${year}-${String(month-1).padStart(2,'0')}`;
}
/** Server-authoritative read-only details. Enforce all earlier checks again at review time. */
export async function buildAdministratorCommitReview({source:rawSource,batch,items,period,meters,readings,actorId,nowIso}){
  const source=parsePreviewRequest(rawSource);
  if(!positive(actorId)||!batch||!period||!Array.isArray(items)||!Array.isArray(meters)||!Array.isArray(readings))reject('SERVER_AUTHORITY_REQUIRED');
  if(batch.status!=='prepared'||Number(batch.initiated_by)!==actorId||Number(batch.reporting_period_id)!==Number(period.id)
    ||Number(source.period_id)!==Number(period.id)||String(batch.source_sha256).toLowerCase()!==source.source_sha256)
    reject('BATCH_NOT_AUTHORIZED_OR_PREPARED');
  if(!/^[a-f0-9]{64}$/i.test(String(batch.preview_sha256)))reject('INVALID_PREVIEW_DIGEST');
  if(!/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(String(batch.batch_id)))reject('INVALID_BATCH_ID');
  if(items.length!==Number(batch.source_positions)||items.length!==source.rows.length)reject('ITEM_COUNT_CHANGED');
  const now=utcTime(nowIso),created=utcTime(batch.created_at);
  if(now<created||now-created>900000)reject('BATCH_EXPIRED');
  const date=externalExcelReadingDateFromPeriod(period);
  const fresh=await buildServerPreparePlan({input:source,period,meters,readings,actorId,batchId:batch.batch_id});
  if(fresh.kind!=='SERVER_PREPARE_PLAN'||fresh.preview_sha256!==String(batch.preview_sha256).toLowerCase())reject('STALE_SERVER_PREVIEW');
  const freshItems=fresh.statements.slice(1,-1).map(s=>({source_ordinal:s.params[1],meter_id:s.params[2],reading_milli:s.params[3],state:s.params[4],reason_code:s.params[5],previous_reading_id:s.params[6],previous_reading_milli:s.params[7]}));
  const byOrdinal=new Map(items.map(item=>[Number(item.source_ordinal),item]));
  if(byOrdinal.size!==items.length)reject('DUPLICATE_STAGED_ITEMS');
  const byMeter=new Map(meters.map(m=>[Number(m.meter_id),m]));
  if(byMeter.size!==meters.length)reject('AMBIGUOUS_METER_REGISTRY');
  const previousYM=previousMonth(period);
  const candidates=[];
  for(const item of freshItems){
    const staged=byOrdinal.get(item.source_ordinal);
    if(!staged||String(staged.state)!==item.state||String(staged.reason_code)!==item.reason_code||
       (staged.meter_id===null?null:Number(staged.meter_id))!==item.meter_id||
       (staged.reading_milli===null?null:Number(staged.reading_milli))!==item.reading_milli||
       (staged.previous_reading_id===null?null:Number(staged.previous_reading_id))!==item.previous_reading_id||
       (staged.previous_reading_milli===null?null:Number(staged.previous_reading_milli))!==item.previous_reading_milli)
      reject('STALE_PREPARED_ITEMS');
    if(item.state!=='MATCHED_PENDING_POLICY')continue;
    if(!positive(item.meter_id)||!positive(item.previous_reading_id)||!nonnegative(item.reading_milli)||!nonnegative(item.previous_reading_milli)||
       item.reading_milli<item.previous_reading_milli)reject('INVALID_APPROVABLE_ITEM');
    const meter=byMeter.get(item.meter_id),row=source.rows[item.source_ordinal];
    if(!meter||Number(meter.active)!==1||!row||upper(row.apartment_number)!==upper(meter.apartment_number)||
      upper(row.serial_number)!==upper(meter.serial_number)||upper(row.source_slot)!==upper(meter.source_slot)||
      String(row.type).trim().toLowerCase()!==String(meter.type).trim().toLowerCase())reject('METER_IDENTITY_CHANGED');
    // Registry corroboration must remain unique at administrator review time.
    if(row.source_serial_origin==='FORMULA_CACHE' &&
       !isUniqueActiveRegistryFormulaIdentity(row,meters))reject('FORMULA_REGISTRY_IDENTITY_CHANGED');
    const prev=collectPreviousMonthReadings(readings.filter(r=>Number(r.meter_id)===item.meter_id),previousYM);
    const selected=selectPreviousMonthReading(prev,previousYM);
    if(selected.ambiguous||!selected.row||Number(selected.row.id)!==item.previous_reading_id||
       Number(selected.row.reading_value)!==item.previous_reading_milli)
      reject('PREVIOUS_READING_CHANGED');
    if(readings.some(r=>Number(r.meter_id)===item.meter_id&&(Number(r.reporting_period_id)===Number(period.id)||String(r.reading_date).slice(0,7)===date.slice(0,7))))
      reject('EXISTING_READING_WINS');
    candidates.push(Object.freeze({source_ordinal:item.source_ordinal,apartment_number:String(meter.apartment_number),
      serial_number:String(meter.serial_number),source_slot:String(meter.source_slot),meter_id:item.meter_id,
      reading_milli:item.reading_milli,previous_reading_milli:item.previous_reading_milli,
      consumption_milli:item.reading_milli-item.previous_reading_milli,
      reading_m3:formatted(item.reading_milli),previous_m3:formatted(item.previous_reading_milli),
      consumption_m3:formatted(item.reading_milli-item.previous_reading_milli)}));
  }
  if(candidates.length!==fresh.candidate_ordinals.length)reject('CANDIDATE_COUNT_CHANGED');
  return Object.freeze({kind:'TEST_ADMIN_COMMIT_REVIEW',writeEnabled:false,commitEnabled:false,
    batch_id:batch.batch_id,preview_sha256:fresh.preview_sha256,period_id:Number(period.id),reading_date:date,
    candidates:Object.freeze(candidates),candidate_count:candidates.length,hold_count:items.filter(i=>i.state==='HOLD_MVX'||i.state==='HOLD_SOURCE').length,
    skipped_count:items.filter(i=>i.state==='SKIP_BLANK').length,source_positions:items.length});
}
