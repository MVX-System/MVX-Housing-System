/** PR-10K.TEST-R21 — synthetic TEST-only source proof client payload.
 * Buffer lives only in the open import dialog; no local storage or file path.
 */
const HEX=/^[a-f0-9]{64}$/i;
const MAX=6_000_000;
async function sha256(data){
  const d=await crypto.subtle.digest('SHA-256',data);
  return [...new Uint8Array(d)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
function base64OfBytes(bytes){
  let out='';const step=0x6000;
  for(let i=0;i<bytes.length;i+=step){
    const chunk=bytes.subarray(i,i+step);
    out+=String.fromCharCode(...chunk);
  }
  return btoa(out);
}
export async function buildIndependentProofRequest({buffer,serverRequest,hostname}){
  if(hostname!=='mvx-housing-system-test.pages.dev')throw new Error('TEST_HOST_REQUIRED');
  if(!(buffer instanceof ArrayBuffer)||buffer.byteLength<100||buffer.byteLength>MAX)
    throw new Error('XLSX_SIZE_REJECTED');
  if(!serverRequest||!Number.isSafeInteger(serverRequest.period_id)||serverRequest.period_id<1||
     !HEX.test(serverRequest.source_sha256)||!Array.isArray(serverRequest.rows)||!serverRequest.rows.length)
    throw new Error('INVALID_PROOF_INPUT');
  const actualHash=await sha256(buffer);
  if(actualHash!==serverRequest.source_sha256.toLowerCase())throw new Error('BUFFER_HASH_CHANGED');
  return {period_id:serverRequest.period_id,source_sha256:actualHash,
    source_rows_sha256:await sha256(new TextEncoder().encode(JSON.stringify(serverRequest.rows))),
    source_xlsx_base64:base64OfBytes(new Uint8Array(buffer))};
}
export function validateIndependentProofResponse(r){
  if(!r||r.ok!==true||r.mode!=='INDEPENDENT_XLSX_SOURCE_PROOF_TEST_ONLY'||
    r.sourceFileIndependentlyParsed!==true||r.sourceBytesRehashed!==true||
    r.clientRowDigestMatched!==true||r.externalWorkbookContentVerified!==false||
    r.formulaCacheTrusted!==false||r.holdReleaseCount!==0||r.writeAuthorized!==false||
    r.prepareAvailable!==false||r.commitAvailable!==false)
    throw new Error('SERVER_SOURCE_PROOF_REJECTED');
  return {verified:true,externalWorkbookContentVerified:false,holdReleaseCount:0};
}
