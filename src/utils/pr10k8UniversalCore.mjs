/** MVX PR-10K.8 universal monthly import: pure, period-independent guards.
 * No environment, database, network, or authorization side effects here.
 */
const fail = code => { throw new Error(code); };
const safeId = x => Number.isSafeInteger(x) && x > 0;
const value = x => Number.isSafeInteger(x) && x >= 0;
const hex = /^[a-f\d]{64}$/i;
const slot = /^(A|K)[123]$/;
const sha = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256',
  typeof value === 'string' ? new TextEncoder().encode(value) : value))]
  .map(x => x.toString(16).padStart(2, '0')).join('');
export const sha256Bytes = sha;
export const monthCode = p => `${Number(p.period_year)}-${String(Number(p.period_month)).padStart(2, '0')}`;
export function datePolicy(period) {
  const y=Number(period?.period_year),m=Number(period?.period_month);
  if (!Number.isInteger(y)||y<2000||y>2100||!Number.isInteger(m)||m<1||m>12||!safeId(Number(period?.id)))fail('INVALID_PERIOD');
  const day=new Date(Date.UTC(y,m,0)).getUTCDate();
  const py=m===1?y-1:y,pm=m===1?12:m-1;
  return Object.freeze({month:`${y}-${String(m).padStart(2,'0')}`,
    readingDate:`${y}-${String(m).padStart(2,'0')}-${String(day).padStart(2,'0')}`,
    previousMonth:`${py}-${String(pm).padStart(2,'0')}`,
    previousMonthEnd:`${py}-${String(pm).padStart(2,'0')}-${String(new Date(Date.UTC(py,pm,0)).getUTCDate()).padStart(2,'0')}`});
}
export function canonicalSourceRows(parsed) {
  if(!parsed?.previewOnly || !Array.isArray(parsed.sourceRows) || parsed.sourceRows.length<1 || parsed.sourceRows.length>1000)fail('INVALID_XLSX_STRUCTURE');
  return parsed.sourceRows.map((r,index)=>{
    if(!safeId(r.source_row) || !slot.test(String(r.source_slot).toUpperCase()))fail('INVALID_SOURCE_POSITION');
    return {source_row:r.source_row,source_slot:r.source_slot.toUpperCase(),
      apartment_number:String(r.apartment_number??''),serial_number:String(r.serial_number??''),
      source_serial_origin:String(r.source_serial_origin??''),type:String(r.type??''),
      reading_value:r.reading_value===null?null:String(r.reading_value??''),
      source_notes:[...(r.source_notes??[])]};
  });
}
export function extractPlanCandidates(plan,rows,period) {
  if(plan?.kind!=='SERVER_PREPARE_PLAN' || !Array.isArray(plan.statements) || !Array.isArray(rows) || !period)fail('PLAN_NOT_READY');
  const selected=[],held=[];
  for(const entry of plan.statements.slice(1,-1)){
    const p=entry?.params;
    if(!Array.isArray(p)||p.length!==8)fail('PREPARED_ITEM_FORMAT_CHANGED');
    const ordinal=p[1],meter_id=p[2],reading_milli=p[3],status=p[4],reason=p[5],previous_reading_id=p[6],previous_reading_milli=p[7];
    if(!Number.isSafeInteger(ordinal) || ordinal<0 || ordinal>=rows.length)fail('ORDINAL_OUT_OF_RANGE');
    const src=rows[ordinal];
    if(status==='HOLD_SOURCE'||status==='HOLD_MVX')held.push({source_ordinal:ordinal,source_row:src.source_row,source_slot:src.source_slot,reason});
    if(status!=='MATCHED_PENDING_POLICY')continue;
    if(!safeId(meter_id)||!safeId(previous_reading_id)||!value(reading_milli)||!value(previous_reading_milli)||reading_milli<previous_reading_milli)fail('CANDIDATE_VALUE_UNSAFE');
    selected.push({source_ordinal:ordinal,source_row:src.source_row,source_slot:src.source_slot,
      apartment_number:src.apartment_number,serial_number:src.serial_number,type:src.type,
      meter_id,reading_milli,previous_reading_id,previous_reading_milli});
  }
  if(selected.length!==plan.candidate_ordinals.length || new Set(selected.map(x=>x.meter_id)).size!==selected.length)fail('CANDIDATES_NOT_UNIQUE');
  return {candidates:selected,holds:held};
}
export async function makePreviewDigest({period,source_sha256,preview_sha256,candidates,holds}) {
  if(!hex.test(source_sha256) || !hex.test(preview_sha256))fail('DIGEST_INVALID');
  return sha(JSON.stringify({version:1,period_id:Number(period.id),source_sha256,preview_sha256,
    selected:candidates.map(x=>[x.source_ordinal,x.meter_id,x.reading_milli,x.previous_reading_id,x.previous_reading_milli]),
    held:holds.map(x=>[x.source_ordinal,x.source_row,x.source_slot])}));
}
