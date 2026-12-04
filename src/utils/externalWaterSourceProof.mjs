/** PR-10K.TEST-R21 — independent source-bytes proof for synthetic TEST XLSX only.
 * No write route, no HOLD release, no external workbook resolution.
 * The browser-supplied digest/parsed values are never an authority: Worker rehashes
 * the uploaded bytes and independently parses OOXML. No file or row content is logged.
 */
import {readRawExternalWaterWorksheet} from './externalWaterServerOOXML.mjs';
import {parseExternalWaterWorksheet} from './externalWaterXlsxParser.mjs';
import {issueSourceBinding} from './externalWaterSourceBinding.mjs';

export const SOURCE_PROOF_PATH='/api/admin/external-water-import/source-proof';
const HOST='mvx-housing-api-test.mvx-system.workers.dev';
const MAX_JSON=8_500_000, MAX_XLSX=6_000_000;
const HEX=/^[a-f0-9]{64}$/i;
const fail=code=>{const e=new Error(code);e.code=code;throw e;};
const digest=async bytes=>{
  const buffer=bytes instanceof Uint8Array?bytes:new TextEncoder().encode(bytes);
  const d=await crypto.subtle.digest('SHA-256',buffer);
  return [...new Uint8Array(d)].map(v=>v.toString(16).padStart(2,'0')).join('');
};
export const sha256Bytes=digest;
export const sourceProofCanonicalRows=parsed=>{
  if(!parsed?.previewOnly || !Array.isArray(parsed.sourceRows) || !parsed.sourceRows.length||parsed.sourceRows.length>1000)
    fail('INVALID_PARSED_SOURCE');
  return parsed.sourceRows.map(r=>({
    source_row:r.source_row,apartment_number:r.apartment_number,serial_number:r.serial_number,
    source_slot:r.source_slot.trim().toUpperCase(),type:r.type,reading_value:r.reading_value,
    source_notes:[...r.source_notes],source_serial_origin:r.source_serial_origin
  }));
};
export const sourceProofRowDigest=async parsed=>digest(JSON.stringify(sourceProofCanonicalRows(parsed)));
export function decodeBase64Strict(s){
  if(typeof s!=='string'||s.length>Math.ceil(MAX_XLSX/3)*4+4 || s.length<100 ||
    s.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))fail('INVALID_BASE64_XLSX');
  let value;try{value=atob(s);}catch{fail('INVALID_BASE64_XLSX');}
  if(value.length>MAX_XLSX||!value.length)fail('SOURCE_FILE_SIZE_REJECTED');
  const bytes=new Uint8Array(value.length);
  for(let i=0;i<value.length;i++)bytes[i]=value.charCodeAt(i);
  return bytes;
}
async function boundedJSON(request){
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))fail('EXPECTED_JSON_CONTENT_TYPE');
  const len=Number(request.headers.get('content-length')||0);
  if(len>MAX_JSON)fail('SOURCE_REQUEST_TOO_LARGE');
  if(!request.body?.getReader)fail('BODY_STREAM_REQUIRED');
  const reader=request.body.getReader();const parts=[];let total=0;
  for(;;){const {done,value}=await reader.read();if(done)break;
    total+=value.byteLength;
    if(total>MAX_JSON){await reader.cancel().catch(()=>{});fail('SOURCE_REQUEST_TOO_LARGE');}
    parts.push(value);
  }
  const joined=new Uint8Array(total);let at=0;for(const p of parts){joined.set(p,at);at+=p.byteLength;}
  let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(joined));}
  catch{fail('INVALID_SOURCE_PROOF_JSON');}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==
    ['period_id','source_sha256','source_xlsx_base64','source_rows_sha256'].sort().join(','))fail('SOURCE_PROOF_KEYS_UNEXPECTED');
  if(!Number.isSafeInteger(value.period_id)||value.period_id<1||!HEX.test(value.source_sha256)||!HEX.test(value.source_rows_sha256))
    fail('INVALID_SOURCE_PROOF_HEADERS');
  return value;
}
export async function inspectIndependentSource({bytes,period_id,source_sha256,source_rows_sha256,period}){
  if(!Number.isSafeInteger(period_id)||period_id<1||period?.id!==period_id||period.status!=='closed')
    fail('SOURCE_PROOF_PERIOD_NOT_CLOSED');
  if(!(bytes instanceof Uint8Array)||bytes.byteLength<100||bytes.byteLength>MAX_XLSX)fail('SOURCE_FILE_SIZE_REJECTED');
  if(!HEX.test(source_sha256)||!HEX.test(source_rows_sha256))fail('INVALID_SOURCE_PROOF_HEADERS');
  if(await digest(bytes)!==source_sha256.toLowerCase())fail('SOURCE_BYTES_SHA256_MISMATCH');
  const worksheet=await readRawExternalWaterWorksheet(bytes);
  const parsed=parseExternalWaterWorksheet(worksheet);
  const rows=sourceProofCanonicalRows(parsed);
  if(rows.some(r=>r.serial_number && !/^(?:TEST-|MVX-SYNTHETIC-)[A-Za-z0-9._-]{1,75}$/.test(r.serial_number)))
    fail('NON_SYNTHETIC_SERIAL_REJECTED');
  if(await sourceProofRowDigest(parsed)!==source_rows_sha256.toLowerCase())fail('BROWSER_SERVER_ROWS_MISMATCH');
  // Bytes and extracted rows are independently verified, not the contents of linked workbooks.
  return {ok:true,mode:'INDEPENDENT_XLSX_SOURCE_PROOF_TEST_ONLY',
    sourceFileIndependentlyParsed:true,sourceBytesRehashed:true,clientRowDigestMatched:true,
    originalFileContentUnmodified:true,formulaCacheTrusted:false,
    externalWorkbookContentVerified:false,periodContentIndependentlyVerified:false,
    writeAuthorized:false,prepareAvailable:false,commitAvailable:false,holdReleaseCount:0,
    counts:{sourceRows:rows.length,sourceHold:parsed.stats.requiresReview,
      formulaCacheRows:rows.filter(r=>r.source_serial_origin==='FORMULA_CACHE').length}};
}
export async function handleIndependentSourceProof(ctx,Auth){
  // Do not parse or hash even one untrusted byte without the existing Admin gate.
  const admin=await Auth.requireAdmin(ctx);
  if(!admin)return {ok:false,error:'forbidden',writeAuthorized:false};
  let url;try{url=new URL(ctx.request.url);}catch{return {ok:false,error:'test_api_only',writeAuthorized:false};}
  if(url.hostname!==HOST||String(ctx.env?.MVX_ENVIRONMENT)!=='test')
    return {ok:false,error:'test_api_only',writeAuthorized:false};
  if(!ctx.env?.DB)return {ok:false,error:'main_db_unavailable',writeAuthorized:false};
  try{
    const input=await boundedJSON(ctx.request);
    // Reject invalid period before decoding/expanding the uploaded file.
    const period=await ctx.env.DB.prepare('SELECT id,period_year,period_month,status FROM water_reporting_periods WHERE id=? LIMIT 1')
      .bind(input.period_id).first();
    if(!period||period.status!=='closed')return {ok:false,error:'period_not_closed',writeAuthorized:false};
    const bytes=decodeBase64Strict(input.source_xlsx_base64);
    const proof=await inspectIndependentSource({...input,period,bytes});
    // Optional new TEST secret; R21's read-only Verify remains functional if it is absent.
    const secret=ctx.env?.EXTERNAL_WATER_SOURCE_BINDING_SECRET;
    if(!secret)return {...proof,sourceBindingAvailable:false,sourceBindingToken:null};
    const actorId=Number(admin.user_id);
    if(!Number.isSafeInteger(actorId)||actorId<=0)fail('SOURCE_BINDING_ACTOR_REQUIRED');
    const sourceBindingToken=await issueSourceBinding({secret,actorId,period,
      source:{period_id:input.period_id,source_sha256:input.source_sha256,
        source_rows_sha256:input.source_rows_sha256}});
    return {...proof,sourceBindingAvailable:true,sourceBindingToken,
      sourceBindingLifetimeSeconds:480};
  }catch(e){
    // Never echo raw parsing/Excel errors or source content to clients or logs.
    const known=e?.code;
    return {ok:false,error:typeof known==='string' && /^[A-Z0-9_]{3,80}$/.test(known)?known:'SOURCE_PROOF_REJECTED',
      writeAuthorized:false,holdReleaseCount:0};
  }
}
