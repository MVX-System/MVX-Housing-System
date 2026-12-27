/** PR-10K.8B5E.2 — server-side TEST prepare candidate. Not connected to the Worker.
 * All `period`, `meters`, `readings`, `actorId` MUST come from authenticated TEST D1.
 * `input` is a request object validated using B5C's strict parser.
 * This module is incapable of inserting water_meter_readings and does not select reading_date.
 * B5E.10: PREPARE v2 captures trusted previous reading ID+millis per approvable item.
 */
import { classifyServerPreview, parsePreviewRequest, parseSourceMilli, selectPreviousMonthReading, collectPreviousMonthReadings, isUniqueActiveRegistryFormulaIdentity } from './externalWaterImportServer.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const REASON = /^[A-Z][A-Z0-9_]{1,127}$/;
const HASH = /^[0-9a-f]{64}$/;
const key = x => String(x ?? '').trim().toUpperCase();
const validId = x => Number.isSafeInteger(x) && x > 0;
function reject(reason) { throw new Error(reason); }

function assertAuthority({actorId, period, meters, readings}) {
  if (!validId(actorId)) reject('VERIFIED_ADMIN_ID_REQUIRED');
  if (!period || !validId(Number(period.id)) || period.status !== 'closed' ||
      !Number.isSafeInteger(Number(period.period_year)) ||
      !Number.isSafeInteger(Number(period.period_month)) ||
      !Array.isArray(meters) || !Array.isArray(readings)) reject('SERVER_AUTHORITY_REQUIRED');
}
function exactServerMeter(source, meters) {
  const items = meters.filter(m => key(m.apartment_number) === key(source.apartment_number) &&
    key(m.serial_number) === key(source.serial_number));
  if (items.length !== 1) reject('PENDING_IDENTITY_NOT_UNIQUE');
  const meter = items[0];
  if (!validId(Number(meter.meter_id)) || Number(meter.active) !== 1 ||
      key(meter.source_slot) !== key(source.source_slot) ||
      String(meter.type).toLowerCase().trim() !== String(source.type).toLowerCase().trim())
    reject('PENDING_METER_CHANGED');
  return Number(meter.meter_id);
}
/** Snapshot the uniquely selected active previous-month reading from trusted D1 arrays.
 * Never derive previous reading IDs or values from browser source rows.
 */
function trustedPreviousSnapshot({meterId,period,readings}) {
  const y=Number(period.period_year),m=Number(period.period_month);
  const prev=m===1?`${y-1}-12`:`${y}-${String(m-1).padStart(2,'0')}`;
  const prior=collectPreviousMonthReadings(readings.filter(r=>Number(r.meter_id)===meterId),prev);
  const selected=selectPreviousMonthReading(prior,prev);
  if (selected.ambiguous || !selected.row) reject('PREVIOUS_READING_NOT_UNIQUE');
  const item=selected.row,id=Number(item.id),milli=Number(item.reading_value);
  if (!validId(id)||!Number.isSafeInteger(milli)||milli<0)
    reject('TRUSTED_PREVIOUS_SNAPSHOT_UNAVAILABLE');
  return Object.freeze({previous_reading_id:id,previous_reading_milli:milli});
}
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2,'0')).join('');
async function canonicalSha256(object) {
  if (!globalThis.crypto?.subtle?.digest) reject('CRYPTO_NOT_AVAILABLE');
  const encoded = new TextEncoder().encode(JSON.stringify(object));
  return hex(await globalThis.crypto.subtle.digest('SHA-256',encoded));
}

/** Prepare does no D1 operations. All classification is recomputed from the server arrays. */
export async function buildServerPreparePlan({input:requestBody, period, meters, readings, actorId, batchId}) {
  assertAuthority({actorId, period, meters, readings});
  const input = parsePreviewRequest(requestBody);
  if (Number(input.period_id) !== Number(period.id)) reject('PERIOD_MISMATCH');
  if (typeof batchId !== 'string' || !UUID.test(batchId)) reject('INVALID_BATCH_ID');
  const evaluated = classifyServerPreview({input, period, meters, readings});
  if (evaluated.rows.length !== input.rows.length) reject('PREVIEW_ROW_COUNT_MISMATCH');
  const seenMeterIds = new Set();
  const items = evaluated.rows.map((out, sourceOrdinal) => {
    const row = input.rows[sourceOrdinal];
    if (out.source_row !== row.source_row || key(out.source_slot) !== key(row.source_slot))
      reject('PREVIEW_SOURCE_POSITION_MISMATCH');
    if (!REASON.test(out.reason) || !['SKIP_BLANK','HOLD_SOURCE','HOLD_MVX',
      'KEEP_MVX','SAME_VALUE','MATCHED_PENDING_POLICY'].includes(out.status)) reject('INVALID_CLASSIFICATION');
    let meterId = null, readingMilli = null;
    let previousId=null, previousMilli=null;
    if (out.status === 'MATCHED_PENDING_POLICY') {
      // Do not trust an earlier Preview: revalidate formula identity from D1.
      if (row.source_serial_origin==='FORMULA_CACHE' &&
          !isUniqueActiveRegistryFormulaIdentity(row,meters)) reject('FORMULA_REGISTRY_IDENTITY_NOT_UNIQUE');
      meterId = exactServerMeter(row, meters);
      if (seenMeterIds.has(meterId)) reject('DUPLICATE_APPROVABLE_METER');
      seenMeterIds.add(meterId);
      const p = parseSourceMilli(row);
      if (!p.ok || !Number.isSafeInteger(p.milli) || p.milli < 0) reject('UNSAFE_VALUE');
      readingMilli = p.milli;
      const snapshot=trustedPreviousSnapshot({meterId,period,readings});
      if (readingMilli < snapshot.previous_reading_milli) reject('NEGATIVE_CONSUMPTION');
      previousId=snapshot.previous_reading_id;
      previousMilli=snapshot.previous_reading_milli;
    }
    return Object.freeze({source_ordinal:sourceOrdinal, meter_id:meterId,
      reading_milli:readingMilli,state:out.status,reason_code:out.reason,
      previous_reading_id:previousId,previous_reading_milli:previousMilli});
  });
  const counts = evaluated.counts;
  const pendingCount = counts.MATCHED_PENDING_POLICY;
  if (!Number.isSafeInteger(pendingCount) || pendingCount !== seenMeterIds.size) reject('INCONSISTENT_PENDING_COUNT');
  // No batch is persisted when nothing is eligible for a later manual approval.
  if (pendingCount === 0) return Object.freeze({kind:'NO_APPROVABLE_ITEMS',counts,writeAuthorized:false,statements:[]});
  const canonical = {v:2,period_id:Number(period.id),source_sha256:input.source_sha256,items};
  const previewSha256 = await canonicalSha256(canonical);
  if (!HASH.test(previewSha256)) reject('INVALID_CANONICAL_DIGEST');
  const statements = [];
  const add = (sql,...params) => statements.push({sql:sql.replace(/\s+/g,' ').trim(),params});
  add(`INSERT INTO water_external_import_batches
    (batch_id,reporting_period_id,initiated_by,source_sha256,preview_sha256,status,source_positions)
    VALUES (?,?,?,?,?,'prepared',?)`,
    batchId.toLowerCase(),Number(period.id),actorId,input.source_sha256,previewSha256,items.length);
  for (const item of items) add(`INSERT INTO water_external_import_items
    (batch_id,source_ordinal,meter_id,reading_milli,state,reason_code,previous_reading_id,previous_reading_milli)
    VALUES (?,?,?,?,?,?,?,?)`,
    batchId.toLowerCase(),item.source_ordinal,item.meter_id,item.reading_milli,item.state,item.reason_code,
    item.previous_reading_id,item.previous_reading_milli);
  add(`INSERT INTO water_external_import_events
    (batch_id,actor_user_id,event_kind,count_affected,reason_code)
    VALUES (?,?,'PREPARED',?,NULL)`,batchId.toLowerCase(),actorId,pendingCount);
  return Object.freeze({kind:'SERVER_PREPARE_PLAN',batch_id:batchId.toLowerCase(),
    preview_sha256:previewSha256,source_positions:items.length,counts,
    candidate_ordinals:items.filter(x=>x.state==='MATCHED_PENDING_POLICY').map(x=>x.source_ordinal),
    writeAuthorized:false,readingDateDecided:false,statements});
}

/** Separate execution adapter. NOT invoked in offline tests against a real database.
 * Future Worker must pass an authenticated actor and authority arrays from TEST D1.
 */
export async function executeServerPreparePlan(db, plan) {
  if (!db?.prepare || !db?.batch || plan?.kind!=='SERVER_PREPARE_PLAN' ||
      !Array.isArray(plan.statements) || plan.statements.length !== plan.source_positions + 2)
    reject('INVALID_PREPARE_EXECUTION');
  const prepared = plan.statements.map(s => db.prepare(s.sql).bind(...s.params));
  // Cloudflare D1.batch is atomic; never run these statements separately.
  return db.batch(prepared);
}
