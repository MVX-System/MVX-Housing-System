/** PR-10K.8B5E.5: prepare an exact-source, TEST-only server review request.
 * No file path, file name, local registry decisions or browser-derived approvals are transmitted.
 */
export const SERVER_PREVIEW_PATH='/api/admin/external-water-import/preview';
export const SERVER_PREPARE_PATH='/api/admin/external-water-import/prepare';
const SHA=/^[a-f0-9]{64}$/i;
const SLOT=/^(A|K)[123]$/;
const OWN=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
export async function sha256OfXlsxBuffer(buffer){
  if(!(buffer instanceof ArrayBuffer) || !buffer.byteLength || !globalThis.crypto?.subtle) throw new Error('SOURCE_DIGEST_UNAVAILABLE');
  const digest=await globalThis.crypto.subtle.digest('SHA-256',buffer);
  return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
export function buildB5E5ServerRequest(parsed,period,sha){
  if(!period || period.status!=='closed' || !Number.isSafeInteger(Number(period.id)) || Number(period.id)<=0)
    throw new Error('PERIOD_NOT_CLOSED');
  if(typeof sha!=='string' || !SHA.test(sha)) throw new Error('INVALID_SOURCE_DIGEST');
  if(!parsed?.previewOnly || !Array.isArray(parsed.sourceRows) || parsed.sourceRows.length<1 || parsed.sourceRows.length>1000)
    throw new Error('INVALID_SOURCE_ROWS');
  const rows=parsed.sourceRows.map(r=>{
    if(!Number.isSafeInteger(r.source_row)||r.source_row<1 ||
       !['apartment_number','serial_number','source_slot','type','source_serial_origin'].every(k=>typeof r[k]==='string') ||
       !(typeof r.reading_value==='string'||r.reading_value===null) ||
       !Array.isArray(r.source_notes) || !r.source_notes.every(n=>typeof n==='string'))
       throw new Error('INVALID_SOURCE_ROW');
    if(r.source_slot.length>128 || r.apartment_number.length>128 || r.serial_number.length>128 ||
       r.type.length>128 || r.source_serial_origin.length>32 ||
       (typeof r.reading_value==='string' && r.reading_value.length>64) ||
       r.source_notes.length>16 || r.source_notes.some(x=>x.length>128)) throw new Error('INVALID_SOURCE_ROW');
    const slot=r.source_slot.trim().toUpperCase();
    if(!SLOT.test(slot)) throw new Error('INVALID_SOURCE_SLOT');
    return {
      source_row:r.source_row,
      apartment_number:r.apartment_number,
      serial_number:r.serial_number,
      source_slot:slot,
      type:r.type,
      reading_value:r.reading_value,
      source_notes:[...r.source_notes],
      source_serial_origin:r.source_serial_origin,
    };
  });
  const payload={period_id:Number(period.id),source_sha256:sha.toLowerCase(),rows};
  if(new TextEncoder().encode(JSON.stringify(payload)).byteLength>500000) throw new Error('REQUEST_TOO_LARGE');
  return payload;
}
const KEYS=['SKIP_BLANK','HOLD_SOURCE','HOLD_MVX','KEEP_MVX','SAME_VALUE','MATCHED_PENDING_POLICY'];
export function safeServerPreviewCounts(response){
  if(!response || response.ok!==true || response.serverRevalidated!==true || response.writeAuthorized!==false || response.commitAvailable!==false)
    throw new Error('INVALID_SERVER_PREVIEW');
  const out={};
  for(const k of KEYS){const n=response.counts?.[k];if(!Number.isSafeInteger(n)||n<0) throw new Error('INVALID_SERVER_COUNTS');out[k]=n;}
  return out;
}
export function safePreparedBatch(response){
  if(!response || response.ok!==true || response.writeAuthorized!==false || response.commitAvailable!==false)
    throw new Error('INVALID_SERVER_PREPARE');
  if(response.prepared===false && response.candidate_count===0)return {prepared:false,candidate_count:0};
  if(response.prepared!==true || !Number.isSafeInteger(response.candidate_count) || response.candidate_count<1 ||
    !/^[0-9a-f-]{36}$/i.test(response.batch_id||'') || !SHA.test(response.preview_sha256||''))
    throw new Error('INVALID_SERVER_PREPARE');
  return {prepared:true,candidate_count:response.candidate_count,batch_id:response.batch_id};
}
