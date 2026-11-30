/** PR-10K.8B5E.9: pure offline Commit candidate, NO Worker route, NO live executor.
 * All authority arrays, period, batch, staged items, actorId and nowIso MUST come
 * from an authenticated TEST Worker and TEST D1, not the request.
 * Exact source rows are re-evaluated at Commit; client decisions are never trusted.
 */
import { buildServerPreparePlan } from './externalWaterImportPrepareBatch.mjs';
import { parsePreviewRequest } from './externalWaterImportServer.mjs';

// Explicit fail-closed release gate. No package file switches this on.
export const LIVE_COMMIT_ENABLED = false;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const SHA = /^[a-f\d]{64}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const allowed = new Set(['MATCHED_PENDING_POLICY']);
function reject(code) { throw new Error(code); }
function positive(x) { return Number.isSafeInteger(x) && x > 0; }
function nonnegative(x) { return Number.isSafeInteger(x) && x >= 0; }
function canonicalId(x) { return typeof x === 'string' && UUID.test(x) ? x.toLowerCase() : reject('INVALID_BATCH_ID'); }
function canonicalSha(x) { return typeof x === 'string' && SHA.test(x) ? x.toLowerCase() : reject('INVALID_PREVIEW_SHA256'); }
function month(year, month) { return `${year}-${String(month).padStart(2,'0')}`; }
function priorMonth(y,m) {return m===1 ? month(y-1,12):month(y,m-1);}
function validReadingDate(value, period) {
  if (typeof value !== 'string') reject('READING_DATE_EXPLICITLY_REQUIRED');
  const mat = DATE.exec(value);
  if (!mat || Number(mat[1])!==Number(period.period_year) || Number(mat[2])!==Number(period.period_month)) reject('INVALID_READING_DATE');
  const y=Number(mat[1]),m=Number(mat[2]),d=Number(mat[3]);
  if (d<1 || d>new Date(Date.UTC(y,m,0)).getUTCDate()) reject('INVALID_READING_DATE');
  return value;
}
function parseCreatedAt(raw) {
  if(typeof raw!=='string')reject('INVALID_BATCH_TIMESTAMP');
  const time=/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw) ? `${raw.replace(' ','T')}Z` : raw;
  const date=Date.parse(time);if(!Number.isFinite(date))reject('INVALID_BATCH_TIMESTAMP');return date;
}
/** Strict request schema; no client meter IDs, readings, actor or decisions accepted. */
export function parseApproval(request) {
  if (!request || typeof request!=='object' || Array.isArray(request)) reject('INVALID_REQUEST');
  const keys=Object.keys(request).sort();
  const permitted=new Set(['batch_id','preview_sha256','approved_ordinals','confirm','reading_date','source']);
  if(keys.some(k=>!permitted.has(k)))reject('UNTRUSTED_REQUEST_FIELDS');
  const batch_id=canonicalId(request.batch_id), preview_sha256=canonicalSha(request.preview_sha256);
  if(request.confirm!==true)reject('EXPLICIT_CONFIRMATION_REQUIRED');
  if(!Array.isArray(request.approved_ordinals)||request.approved_ordinals.length<1||request.approved_ordinals.length>500||
     request.approved_ordinals.some(x=>!nonnegative(x))||new Set(request.approved_ordinals).size!==request.approved_ordinals.length)
    reject('INVALID_APPROVED_ORDINALS');
  if(!request.source||typeof request.source!=='object')reject('ORIGINAL_SOURCE_REQUIRED');
  const source=parsePreviewRequest(request.source);
  // reading_date is checked against the server-authoritative period later.
  if(typeof request.reading_date!=='string'||!DATE.test(request.reading_date))reject('READING_DATE_EXPLICITLY_REQUIRED');
  return {batch_id,preview_sha256,approved_ordinals:[...request.approved_ordinals].sort((a,b)=>a-b),
    confirm:true,reading_date:request.reading_date,source};
}
function fromAuthority({actorId,period,batch,items,meters,readings,nowIso,approvedDatePolicy}) {
  if(!positive(actorId)||!period||!positive(Number(period.id))||!Number.isSafeInteger(Number(period.period_year))||
    !Number.isSafeInteger(Number(period.period_month))||period.status!=='closed'||!batch||
    !Array.isArray(items)||!Array.isArray(meters)||!Array.isArray(readings))reject('SERVER_AUTHORITY_REQUIRED');
  if(approvedDatePolicy!==true)reject('READING_DATE_POLICY_NOT_APPROVED');
  const now=Date.parse(nowIso);if(!Number.isFinite(now))reject('INVALID_NOW');
  return now;
}
function checkedStagedEquality(staged,recomputed) {
  if(staged.length!==recomputed.length)reject('STALE_PREPARED_ITEMS');
  const a=new Map(staged.map(i=>[i.source_ordinal,i]));
  if(a.size!==staged.length)reject('DUPLICATE_STAGED_ITEMS');
  for(const cur of recomputed){
    const old=a.get(cur.source_ordinal);
    if(!old||String(old.state)!==cur.state||String(old.reason_code)!==cur.reason_code||
       (old.meter_id===null?null:Number(old.meter_id))!==cur.meter_id||
       (old.reading_milli===null?null:Number(old.reading_milli))!==cur.reading_milli)
      reject('STALE_PREPARED_ITEMS');
  }
}
function validateHistory({selected,period,meters,readings,readingDate}){
  const byId=new Map(meters.map(m=>[Number(m.meter_id),m]));
  if(byId.size!==meters.length)reject('AMBIGUOUS_METER_REGISTRY');
  const targetMonth=readingDate.slice(0,7);
  const prev=priorMonth(Number(period.period_year),Number(period.period_month));
  for(const item of selected){
    const meter=byId.get(Number(item.meter_id));
    if(!meter || Number(meter.active)!==1)reject('INACTIVE_OR_MISSING_METER');
    const history=readings.filter(r=>Number(r.meter_id)===Number(item.meter_id));
    if(history.some(r=>Number(r.reporting_period_id)===Number(period.id) || String(r.reading_date??'').slice(0,7)===targetMonth))
      reject('READING_ALREADY_EXISTS');
    const previous=history.filter(r=>r.status==='active'&&String(r.reading_date??'').slice(0,7)===prev);
    if(previous.length!==1||!positive(Number(previous[0].id))||!nonnegative(Number(previous[0].reading_value)))reject('PREVIOUS_READING_NOT_UNIQUE');
    // The accepted B5E.4 Prepare does NOT save this snapshot. Old batches fail closed.
    if(!positive(Number(item.previous_reading_id))||!nonnegative(item.previous_reading_milli))
      reject('PREPARE_SNAPSHOT_NOT_AVAILABLE');
    if(Number(item.previous_reading_id)!==Number(previous[0].id)||
       item.previous_reading_milli!==Number(previous[0].reading_value))
      reject('PREVIOUS_READING_CHANGED_AFTER_PREPARE');
    if(item.reading_milli<Number(previous[0].reading_value))reject('NEGATIVE_CONSUMPTION');
  }
}
function statementsFor({batchId,periodId,actorId,selected,readingDate,nowIso}){
  const out=[];
  const add=(sql,...params)=>out.push({sql:sql.replace(/\s+/g,' ').trim(),params});
  const note=`external_import_batch:${batchId}`;
  add(`INSERT INTO water_external_import_events(batch_id,actor_user_id,event_kind,count_affected)
       VALUES (?,?,'COMMIT_APPROVED',?)`, batchId,actorId,selected.length);
  for(const item of selected){
    add(`UPDATE water_external_import_items SET state='ADD_APPROVED'
         WHERE batch_id=? AND source_ordinal=? AND state='MATCHED_PENDING_POLICY'`,batchId,item.source_ordinal);
    add(`INSERT INTO water_meter_readings
         (meter_id,reading_value,reading_date,submitted_by,status,reporting_period_id,submitted_at,submission_source,source_note)
         SELECT meter_id,reading_milli,?,?, 'active',?,?,'external_excel',?
         FROM water_external_import_items
         WHERE batch_id=? AND source_ordinal=? AND state='ADD_APPROVED'`,
      readingDate,actorId,periodId,nowIso,note,batchId,item.source_ordinal);
    add(`UPDATE water_external_import_items SET state='INSERTED',inserted_reading_id=(
        SELECT r.id FROM water_meter_readings r
        WHERE r.meter_id=? AND r.reporting_period_id=? AND r.submission_source='external_excel' AND r.source_note=?
        ORDER BY r.id DESC LIMIT 1)
        WHERE batch_id=? AND source_ordinal=? AND state='ADD_APPROVED'`,
      Number(item.meter_id),periodId,note,batchId,item.source_ordinal);
  }
  add(`UPDATE water_external_import_batches SET status='committed',approved_count=?,inserted_count=?,committed_at=?
       WHERE batch_id=? AND status='prepared'`,selected.length,selected.length,nowIso,batchId);
  add(`INSERT INTO water_external_import_events(batch_id,actor_user_id,event_kind,count_affected)
       VALUES (?,?,'COMMITTED',?)`,batchId,actorId,selected.length);
  return out;
}
/** Locally plan only; SQL never executes in this module. */
export async function buildOfflineCommitCandidate({request,actorId,period,batch,items,meters,readings,nowIso,approvedDatePolicy=false}){
  const input=parseApproval(request);
  const now=fromAuthority({actorId,period,batch,items,meters,readings,nowIso,approvedDatePolicy});
  if(batch.batch_id!==input.batch_id||Number(batch.initiated_by)!==actorId||
    Number(batch.reporting_period_id)!==Number(period.id)||
    String(batch.preview_sha256).toLowerCase()!==input.preview_sha256)reject('UNAUTHORIZED_BATCH_OR_DIGEST');
  if(Number(input.source.period_id)!==Number(period.id)||String(batch.source_sha256).toLowerCase()!==input.source.source_sha256)
    reject('SOURCE_BATCH_MISMATCH');
  if(batch.status!=='prepared')reject(batch.status==='committed'?'ALREADY_COMMITTED_READONLY':'BATCH_NOT_PREPARED');
  if(Number(batch.source_positions)!==items.length)reject('SOURCE_ITEM_COUNT_CHANGED');
  const age=now-parseCreatedAt(batch.created_at);
  if(age<0||age>15*60*1000)reject('BATCH_EXPIRED');
  const readingDate=validReadingDate(input.reading_date,period);
  const fresh=await buildServerPreparePlan({input:input.source,period,meters,readings,actorId,batchId:input.batch_id});
  if(fresh.kind!=='SERVER_PREPARE_PLAN'||fresh.preview_sha256!==input.preview_sha256)
    reject('STALE_SERVER_PREVIEW');
  // Fresh server classification alone is insufficient; detect all staged state/value differences.
  const recomputed=fresh.statements.slice(1,-1).map(x=>({source_ordinal:x.params[1],meter_id:x.params[2],
    reading_milli:x.params[3],state:x.params[4],reason_code:x.params[5]}));
  checkedStagedEquality(items,recomputed);
  const byOrdinal=new Map(items.map(i=>[i.source_ordinal,i]));
  const selected=input.approved_ordinals.map(i=>byOrdinal.get(i));
  if(selected.some(i=>!i||!allowed.has(i.state)||!positive(Number(i.meter_id))||!nonnegative(Number(i.reading_milli))))
    reject('NON_APPROVABLE_SELECTION');
  const uniqueMeters=new Set(selected.map(i=>Number(i.meter_id)));
  if(uniqueMeters.size!==selected.length)reject('DUPLICATE_SELECTED_METER');
  validateHistory({selected,period,meters,readings,readingDate});
  return Object.freeze({kind:'OFFLINE_ATOMIC_PLAN',writeEnabled:false,period_id:Number(period.id),
    selected_count:selected.length,reading_date:readingDate, batch_id:input.batch_id,
    statements:statementsFor({batchId:input.batch_id,periodId:Number(period.id),actorId,selected,readingDate,nowIso})});
}
/** Fail-closed preview endpoint placeholder: intentionally no commit route registration. */
export async function handleCommitDisabled(){return {ok:false,error:'external_import_commit_not_enabled',writeAuthorized:false};}
