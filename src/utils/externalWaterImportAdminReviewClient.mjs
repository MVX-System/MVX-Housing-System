/** TEST-only read-only client contract. No Commit path, no write approval. */
export const ADMIN_REVIEW_PATH='/api/admin/external-water-import/review';
const UUID=/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const sha=/^[a-f\d]{64}$/i;
const m3=n=>`${Math.floor(n/1000)}.${String(n%1000).padStart(3,'0')}`;
export function buildReadOnlyAdminReviewRequest(source,prepared){
  if(!source||!Array.isArray(source.rows)||source.rows.length<1||!sha.test(source.source_sha256)||
     !Number.isSafeInteger(source.period_id)||source.period_id<=0||
     !prepared?.prepared||!UUID.test(prepared.batch_id??''))throw new Error('INVALID_REVIEW_REQUEST');
  return {batch_id:prepared.batch_id.toLowerCase(),source};
}
export function safeAdministratorReviewResponse(response,expected){
  const r=response?.review;
  if(response?.ok!==true||response?.writeAuthorized!==false||response?.commitAvailable!==false||
    !r||r.kind!=='TEST_ADMIN_COMMIT_REVIEW'||r.writeEnabled!==false||r.commitEnabled!==false||
    !UUID.test(r.batch_id??'')||r.batch_id!==expected.batch_id||
    r.period_id!==expected.source.period_id||!sha.test(r.preview_sha256??'')||
    !/^\d{4}-\d{2}-\d{2}$/.test(r.reading_date??'')||
    !Array.isArray(r.candidates)||r.candidates.length!==r.candidate_count||
    r.candidates.length>500||!Number.isSafeInteger(r.hold_count)||r.hold_count<0)
    throw new Error('INVALID_ADMIN_REVIEW');
  const seen=new Set();
  const candidates=r.candidates.map(c=>{
    if(!Number.isSafeInteger(c.source_ordinal)||c.source_ordinal<0||seen.has(c.source_ordinal)||
       !Number.isSafeInteger(c.meter_id)||c.meter_id<=0||
       !Number.isSafeInteger(c.reading_milli)||c.reading_milli<0||
       !Number.isSafeInteger(c.previous_reading_milli)||c.previous_reading_milli<0||
       !Number.isSafeInteger(c.consumption_milli)||c.consumption_milli!==c.reading_milli-c.previous_reading_milli||
       c.consumption_milli<0||
       !['apartment_number','serial_number','source_slot'].every(k=>typeof c[k]==='string'&&c[k].length<=128)||
       c.reading_m3!==m3(c.reading_milli)||c.previous_m3!==m3(c.previous_reading_milli)||
       c.consumption_m3!==m3(c.consumption_milli))throw new Error('INVALID_ADMIN_REVIEW');
    seen.add(c.source_ordinal);
    return {source_ordinal:c.source_ordinal,consumption_milli:c.consumption_milli,apartment_number:c.apartment_number,
      serial_number:c.serial_number,source_slot:c.source_slot,
      reading_m3:c.reading_m3,previous_m3:c.previous_m3,consumption_m3:c.consumption_m3};
  });
  return {batch_id:r.batch_id,preview_sha256:r.preview_sha256,period_id:r.period_id,reading_date:r.reading_date,hold_count:r.hold_count,
    candidate_count:candidates.length,candidates,writeEnabled:false,commitEnabled:false};
}
