/** PR-10K.8B5E.13E.22 — TEST-only generalized transactional Commit.
 * Routed through externalWaterImportServer.mjs (one Worker route).
 * Runtime feature is OFF by default, requiring separate TEST authorization.
 * Never trusts client meter IDs, readings, accounting dates or policy overrides.
 */
import {B5C_TEST_API_HOST} from './externalWaterImportServer.mjs';
import {buildMonthEndOnlyOfflineCommitPlan,externalExcelReadingDateFromPeriod} from './externalWaterImportMonthEndPolicy.mjs';

const LIMIT=512*1024;
const UUID=/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const SHA=/^[a-f\d]{64}$/i;
const OWN=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key);
const fail=code=>{throw new Error(code);};
function isTest(ctx){try{return new URL(ctx.request.url).hostname===B5C_TEST_API_HOST;}catch{return false;}}
function positive(v){return Number.isSafeInteger(v)&&v>0;}
async function readJson(request){
  if(Number(request?.headers?.get('content-length')||0)>LIMIT)fail('PAYLOAD_TOO_LARGE');
  const reader=request?.body?.getReader?.();
  if(!reader)fail('INVALID_BODY');
  let length=0;const chunks=[];
  for(;;){const {done,value}=await reader.read();if(done)break;
    length+=value.byteLength;if(length>LIMIT){await reader.cancel().catch(()=>{});fail('PAYLOAD_TOO_LARGE');}
    chunks.push(value);
  }
  const bytes=new Uint8Array(length);let offset=0;
  for(const x of chunks){bytes.set(x,offset);offset+=x.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{fail('INVALID_JSON');}
}
function validRequest(req){
  if(!req||typeof req!=='object'||Array.isArray(req)||
     Object.keys(req).sort().join(',')!=='approved_ordinals,batch_id,confirm,preview_sha256,source'||
     typeof req.batch_id!=='string'||!UUID.test(req.batch_id)||
     typeof req.preview_sha256!=='string'||!SHA.test(req.preview_sha256)||req.confirm!==true||
     !Array.isArray(req.approved_ordinals)||!req.approved_ordinals.length||req.approved_ordinals.length>500||
     req.approved_ordinals.some(n=>!Number.isSafeInteger(n)||n<0)||
     new Set(req.approved_ordinals).size!==req.approved_ordinals.length||
     !OWN(req,'source')||!req.source||typeof req.source!=='object')fail('INVALID_COMMIT_REQUEST');
  return {...req,batch_id:req.batch_id.toLowerCase(),preview_sha256:req.preview_sha256.toLowerCase()};
}
function month(year,month){return `${year}-${String(month).padStart(2,'0')}`;}
function monthBefore(y,m){return m===1?month(y-1,12):month(y,m-1);}
function canonicalSql(sql){return sql.replace(/\s+/g,' ').trim();}
/** SQLite JSON1 invalid-JSON expression is a hard SQL error (not a false row),
 * causing Cloudflare D1.batch to roll back the entire transaction. CASE short-circuits.
 * We require an assertion BEFORE every write; no post-commit best-effort rollback.
 */
function guard(sql,...params){
  return {sql:canonicalSql(`SELECT CASE WHEN (${sql}) THEN 1 ELSE json_extract('MVX_COMMIT_GUARD_FAILED', '$') END AS gate`),params};
}
/** Compose one atomic batch. Every guard re-reads current D1 values INSIDE batch.
 * This function has no D1 calls; the handler is the only executor.
 */
export function guardedCommitStatements({plan,batch,items,period,actorId}){
  if(plan?.kind!=='OFFLINE_ATOMIC_PLAN'||plan.writeEnabled!==false||
     !positive(actorId)||!period||!Array.isArray(items)||!batch||!positive(Number(batch.source_positions)))
    fail('INVALID_OFFLINE_PLAN');
  const sel=items.filter(x=>plan.selected_ordinals?.includes(Number(x.source_ordinal)));
  // Selected ordinals are supplied by the validated request after offline planning.
  if(!Array.isArray(plan.selected_ordinals)||sel.length!==plan.selected_count||
     new Set(sel.map(x=>Number(x.meter_id))).size!==sel.length||sel.length<1)fail('INVALID_SELECTED_ITEMS');
  const id=plan.batch_id, per=Number(period.id), ym=plan.reading_date.slice(0,7);
  const previous=monthBefore(Number(period.period_year),Number(period.period_month));
  const statements=[];
  const add=(sql,...params)=>statements.push(guard(sql,...params));
  add(`SELECT COUNT(*)=1 FROM water_external_import_batches WHERE batch_id=? AND status='prepared'
     AND initiated_by=? AND reporting_period_id=? AND source_sha256=? AND preview_sha256=? AND source_positions=?`,
    id,actorId,per,batch.source_sha256, batch.preview_sha256,Number(batch.source_positions));
  add(`SELECT COUNT(*)=1 FROM water_reporting_periods WHERE id=? AND status='closed' AND period_year=? AND period_month=?`,
    per,Number(period.period_year),Number(period.period_month));
  add(`SELECT COUNT(*)=? FROM water_external_import_items WHERE batch_id=?`,items.length,id);
  // Detect stale UNSELECTED rows as well: no stage row can change after planning.
  for(const item of items){
    const same=(field,value)=>value==null?`${field} IS NULL`:`${field}=?`;
    const clauses=['batch_id=?','source_ordinal=?','state=?','reason_code=?',same('meter_id',item.meter_id),same('reading_milli',item.reading_milli),
      same('previous_reading_id',item.previous_reading_id),same('previous_reading_milli',item.previous_reading_milli)];
    const values=[id,item.source_ordinal,item.state,item.reason_code,...[
      item.meter_id,item.reading_milli,item.previous_reading_id,item.previous_reading_milli].filter(v=>v!=null)];
    add(`SELECT COUNT(*)=1 FROM water_external_import_items WHERE ${clauses.join(' AND ')}`,...values);
  }
  for(const item of sel){
    const meter=Number(item.meter_id), reading=Number(item.reading_milli), prevId=Number(item.previous_reading_id), prev=Number(item.previous_reading_milli);
    if(!positive(meter)||!positive(prevId)||!Number.isSafeInteger(reading)||!Number.isSafeInteger(prev)||reading<prev)
      fail('INVALID_SELECTED_SNAPSHOT');
    add(`SELECT COUNT(*)=1 FROM water_meters WHERE id=? AND active=1`,meter);
    add(`SELECT COUNT(*)=1 FROM water_meter_readings WHERE id=? AND meter_id=? AND reading_value=?
       AND status='active' AND substr(reading_date,1,7)=?`,prevId,meter,prev,previous);
    add(`SELECT COUNT(*)=1 FROM water_meter_readings WHERE meter_id=? AND status='active' AND substr(reading_date,1,7)=?`,meter,previous);
    add(`SELECT COUNT(*)=0 FROM water_meter_readings WHERE meter_id=? AND (reporting_period_id=? OR substr(reading_date,1,7)=?)`,meter,per,ym);
  }
  // The trusted prior offline planner has already validated policy and snapshots.
  for(const s of plan.statements){
    if(typeof s.sql!=='string'||!/^(INSERT|UPDATE)\s/i.test(s.sql)||!Array.isArray(s.params))fail('INVALID_COMMIT_STATEMENTS');
    statements.push({sql:canonicalSql(s.sql),params:s.params});
  }
  return statements;
}
export async function buildGuardedCommitFromD1({db,request,actorId,nowIso}){
  if(!db?.prepare||!db?.batch||!positive(actorId))fail('AUTHORITY_UNAVAILABLE');
  const req=validRequest(request);
  const batch=await db.prepare(`SELECT batch_id,reporting_period_id,initiated_by,source_sha256,preview_sha256,
     status,source_positions,created_at FROM water_external_import_batches WHERE batch_id=? LIMIT 1`).bind(req.batch_id).first();
  if(!batch||batch.status!=='prepared'||Number(batch.initiated_by)!==actorId)fail('BATCH_NOT_PREPARED_OR_OWNED');
  const period=await db.prepare('SELECT id,period_year,period_month,status FROM water_reporting_periods WHERE id=? LIMIT 1')
    .bind(batch.reporting_period_id).first();
  if(!period||period.status!=='closed')fail('PERIOD_NOT_CLOSED');
  const its=await db.prepare(`SELECT source_ordinal,meter_id,reading_milli,state,reason_code,
     previous_reading_id,previous_reading_milli FROM water_external_import_items WHERE batch_id=? ORDER BY source_ordinal`).bind(req.batch_id).all();
  const mets=await db.prepare(`SELECT wm.id AS meter_id,a.number AS apartment_number,wm.serial_number,wm.source_slot,wm.type,wm.active
     FROM water_meters wm JOIN apartments a ON a.id=wm.apartment_id`).all();
  const y=Number(period.period_year),m=Number(period.period_month);
  const reads=await db.prepare(`SELECT id,meter_id,reading_value,reading_date,reporting_period_id,status
     FROM water_meter_readings WHERE reporting_period_id=? OR substr(reading_date,1,7) IN (?,?)`)
      .bind(period.id,month(y,m),monthBefore(y,m)).all();
  if(!Array.isArray(its?.results)||!Array.isArray(mets?.results)||!Array.isArray(reads?.results))fail('D1_READ_FAILED');
  const context={request:req,actorId,period,batch,items:its.results,meters:mets.results,readings:reads.results,nowIso};
  const plan=await buildMonthEndOnlyOfflineCommitPlan(context);
  const selected_ordinals=[...req.approved_ordinals].sort((a,b)=>a-b);
  const prepared={...plan,selected_ordinals};
  return {plan:prepared,period,statements:guardedCommitStatements({plan:prepared,batch,items:its.results,period,actorId})};
}
/** PR-10K.8B5E.13E.22 — generalized TEST transactional Commit.
 * Count snapshots are read from trusted D1; no fixed month, batch size, meter,
 * resident identity or baseline. All counts are checked again INSIDE D1.batch.
 * Original readings are INSERT-only; resident rows are never updated or deleted.
 */
const monthReadingCountSql = `SELECT COUNT(*) FROM water_meter_readings WHERE substr(reading_date,1,7)=?`;
const periodReadingCountSql = `SELECT COUNT(*) FROM water_meter_readings WHERE reporting_period_id=?`;
const periodResidentCountSql = `SELECT COUNT(*) FROM water_meter_readings
  WHERE reporting_period_id=? AND submission_source='resident_portal'`;
const periodExternalCountSql = `SELECT COUNT(*) FROM water_meter_readings
  WHERE reporting_period_id=? AND submission_source='external_excel'`;
function countGuard(sql,count,...args){return guard(`(${sql})=?`,...args,count);}
function nonnegativeInt(n){return Number.isSafeInteger(n)&&n>=0;}
export function guardedGeneralCommitBatch({request,plan,period,statements,dbSnapshot}){
  const id=Number(period?.id);
  const n=Number(plan?.selected_count);
  if(!positive(id)||period.status!=='closed'||
    !Number.isSafeInteger(period.period_year)||!Number.isSafeInteger(period.period_month)||
    Number(request?.source?.period_id)!==id || Number(plan?.period_id)!==id ||
    !Array.isArray(request?.approved_ordinals) ||
    request.approved_ordinals.length!==n || !Number.isSafeInteger(n)||n<1||n>500 ||
    new Set(request.approved_ordinals).size!==n ||
    !Array.isArray(statements)||!statements.length ||
    !/^\d{4}-\d{2}-\d{2}$/.test(plan.reading_date||'') ||
    plan.reading_date!==externalExcelReadingDateFromPeriod(period) ||
    !dbSnapshot || !['total_readings','month_readings','period_readings',
        'resident_readings','external_readings'].every(k=>nonnegativeInt(dbSnapshot[k])) ||
    !Number.isSafeInteger(dbSnapshot.total_readings+n) ||
    !Number.isSafeInteger(dbSnapshot.month_readings+n) ||
    !Number.isSafeInteger(dbSnapshot.period_readings+n) ||
    !Number.isSafeInteger(dbSnapshot.external_readings+n))fail('GENERAL_COMMIT_SCOPE_OR_SNAPSHOT_INVALID');
  const ym=plan.reading_date.slice(0,7), batchId=plan.batch_id;
  if(!UUID.test(batchId||''))fail('INVALID_BATCH_ID');
  return [
    guard(`SELECT COUNT(*)=1 FROM water_reporting_periods
      WHERE id=? AND period_year=? AND period_month=? AND status='closed'`,
      id,period.period_year,period.period_month),
    // Existing/legacy prepared batches cannot be committed without a D1 attestation event.
    // R22 intentionally creates no such event: true authorization remains future work.
    guard(`SELECT COUNT(*)=1 FROM water_external_import_events e
      JOIN water_external_import_batches b ON e.batch_id=b.batch_id
      WHERE e.batch_id=? AND e.event_kind='SOURCE_BINDING_VERIFIED'
      AND e.actor_user_id=b.initiated_by`,batchId),
    countGuard('SELECT COUNT(*) FROM water_meter_readings',dbSnapshot.total_readings),
    countGuard(monthReadingCountSql,dbSnapshot.month_readings,ym),
    countGuard(periodReadingCountSql,dbSnapshot.period_readings,id),
    countGuard(periodResidentCountSql,dbSnapshot.resident_readings,id),
    countGuard(periodExternalCountSql,dbSnapshot.external_readings,id),
    ...statements,
    // Fail-closed postconditions: no partial insert, no incomplete audit, no
    // changes to existing resident readings even when the period has resident rows.
    countGuard('SELECT COUNT(*) FROM water_meter_readings',dbSnapshot.total_readings+n),
    countGuard(monthReadingCountSql,dbSnapshot.month_readings+n,ym),
    countGuard(periodReadingCountSql,dbSnapshot.period_readings+n,id),
    countGuard(periodResidentCountSql,dbSnapshot.resident_readings,id),
    countGuard(periodExternalCountSql,dbSnapshot.external_readings+n,id),
    guard(`SELECT COUNT(*)=1 FROM water_external_import_batches
      WHERE batch_id=? AND status='committed' AND reporting_period_id=?
      AND approved_count=? AND inserted_count=?`,batchId,id,n,n),
    guard(`SELECT COUNT(*)=? FROM water_external_import_items
      WHERE batch_id=? AND state='INSERTED' AND inserted_reading_id IS NOT NULL`,n,batchId),
    guard(`SELECT COUNT(*)=? FROM water_external_import_items AS i
      JOIN water_meter_readings AS r ON r.id=i.inserted_reading_id
      WHERE i.batch_id=? AND i.state='INSERTED'
      AND r.meter_id=i.meter_id AND r.reading_value=i.reading_milli
      AND r.reading_date=? AND r.reporting_period_id=?
      AND r.status='active' AND r.submission_source='external_excel'
      AND r.source_note=?`,n,batchId,plan.reading_date,id,`external_import_batch:${batchId}`)
  ];
}
/** Registered by the existing Worker route, but disabled unless TEST env opts in. */
export async function handleExternalWaterImportCommit(ctx,Auth){
  if(!isTest(ctx))return {ok:false,error:'test_api_only',writeAuthorized:false};
  if(ctx.env?.EXTERNAL_WATER_IMPORT_COMMIT_ENABLED!=='true')
    return {ok:false,error:'external_import_commit_not_enabled',writeAuthorized:false};
  if(ctx.env?.EXTERNAL_WATER_SOURCE_BINDING_COMMIT_ENABLED!=='true')
    return {ok:false,error:'source_binding_commit_not_enabled',writeAuthorized:false};
  const admin=await Auth.requireAdmin(ctx);
  if(!admin)return {ok:false,error:'forbidden',writeAuthorized:false};
  const actorId=Number(admin.user_id);
  if(!positive(actorId))return {ok:false,error:'verified_admin_identity_missing',writeAuthorized:false};
  const db=ctx.env?.DB;
  if(!db?.prepare||!db?.batch)return {ok:false,error:'authority_unavailable',writeAuthorized:false};
  let input;
  try{input=validRequest(await readJson(ctx.request));}
  catch{return {ok:false,error:'invalid_request',writeAuthorized:false};}
  try{
    const {plan,period,statements}=await buildGuardedCommitFromD1({db,request:input,actorId,nowIso:new Date().toISOString()});
    // Fresh trusted D1 counts; the transaction repeats every assertion.
    const ym=plan.reading_date.slice(0,7);
    const snapshot=await db.prepare(`SELECT COUNT(*) AS total_readings,
      (SELECT COUNT(*) FROM water_meter_readings WHERE substr(reading_date,1,7)=?) AS month_readings,
      (SELECT COUNT(*) FROM water_meter_readings WHERE reporting_period_id=?) AS period_readings,
      (SELECT COUNT(*) FROM water_meter_readings WHERE reporting_period_id=?
         AND submission_source='resident_portal') AS resident_readings,
      (SELECT COUNT(*) FROM water_meter_readings WHERE reporting_period_id=?
         AND submission_source='external_excel') AS external_readings
      FROM water_meter_readings`).bind(ym,period.id,period.id,period.id).first();
    const dbSnapshot={total_readings:snapshot?.total_readings,
      month_readings:snapshot?.month_readings,
      period_readings:snapshot?.period_readings,
      resident_readings:snapshot?.resident_readings,
      external_readings:snapshot?.external_readings};
    const guarded=guardedGeneralCommitBatch({request:input,plan,period,statements,dbSnapshot});
    // Cloudflare D1.batch executes in one transaction. A guard SQL error cancels all writes.
    const result=await db.batch(guarded.map(s=>db.prepare(s.sql).bind(...s.params)));
    if(!Array.isArray(result)||result.length!==guarded.length||result.some(r=>r?.success===false))
      throw new Error('D1_BATCH_COMPLETION_UNCERTAIN');
    return {ok:true,committed:true,batch_id:plan.batch_id,inserted_count:plan.selected_count,
      reading_date:plan.reading_date,writeAuthorized:true};
  }catch{return {ok:false,error:'commit_unavailable_or_stale',writeAuthorized:false};}
}
export function registerExternalWaterImportCommitRoute({Router,Auth}){
  // Deliberately never invoked in worker.js during this PR.
  Router.register('POST','/api/admin/external-water-import/commit',ctx=>handleExternalWaterImportCommit(ctx,Auth));
}
