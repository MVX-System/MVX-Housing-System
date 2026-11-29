import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256OfXlsxBuffer,buildB5E5ServerRequest,safeServerPreviewCounts,safePreparedBatch,SERVER_PREVIEW_PATH,SERVER_PREPARE_PATH} from '../src/utils/externalWaterServerReviewRequest.mjs';
const period={id:7,status:'closed',period_year:2026,period_month:10};
const row={source_row:17,apartment_number:'SYN-101',serial_number:'SYN-12345',source_slot:'A1',type:'cold',reading_value:'0.001',source_notes:[],source_serial_origin:'TEXT'};
const parsed={previewOnly:true,sourceRows:[row],stats:{validReadings:1}};
const h='a'.repeat(64);
const raw=()=>buildB5E5ServerRequest(parsed,period,h);
test('builds exact source request without client-side meter or approvals',()=>{
 const o=raw();assert.equal(o.period_id,7);assert.equal(o.source_sha256,h);assert.equal(o.rows[0].reading_value,'0.001');
 assert.deepEqual(Object.keys(o.rows[0]),['source_row','apartment_number','serial_number','source_slot','type','reading_value','source_notes','source_serial_origin']);
 assert.equal(JSON.stringify(o).includes('writeAuthorized'),false);
});
test('period must be closed, no guessed period id',()=>{
 for(const x of [{...period,status:'finalized'},{...period,id:null},{...period,status:undefined}])assert.throws(()=>buildB5E5ServerRequest(parsed,x,h));
});
test('returns original fractional digits and formula notes unchanged',()=>{
 const p={...parsed,sourceRows:[{...row,reading_value:'12.00000',source_notes:['FORMULA_SERIAL_CACHE_REQUIRES_REVIEW'],source_serial_origin:'FORMULA_CACHE'}]};
 const request=buildB5E5ServerRequest(p,period,h); assert.equal(request.rows[0].reading_value,'12.00000'); assert.equal(request.rows[0].source_serial_origin,'FORMULA_CACHE');
});
test('rejects nonstring reading and missing source origin',()=>{
 assert.throws(()=>buildB5E5ServerRequest({...parsed,sourceRows:[{...row,reading_value:1.234}]},period,h));
 assert.throws(()=>buildB5E5ServerRequest({...parsed,sourceRows:[{...row,source_serial_origin:null}]},period,h));
});
test('rejects invalid slot and invalid digest and excessive payload',()=>{
 assert.throws(()=>buildB5E5ServerRequest({...parsed,sourceRows:[{...row,source_slot:'CW-E1'}]},period,h));
 assert.throws(()=>buildB5E5ServerRequest(parsed,period,'xyz'));
 const p={...parsed,sourceRows:Array.from({length:1001},(_,i)=>({...row,source_row:i+1}))};
 assert.throws(()=>buildB5E5ServerRequest(p,period,h));
});
test('digest is SHA256 of bytes, not name or JS value',async()=>{
 const digest=await sha256OfXlsxBuffer(new TextEncoder().encode('synthetic only').buffer);
 assert.equal(digest,'dc7299a5dd1289ef57bac22a5c720a2089af8cbcf437bb7a5b8f9751af02a19d');
});
test('requires serverRevalidated, rejects write-authorized preview',()=>{
 const counts={SKIP_BLANK:0,HOLD_SOURCE:2,HOLD_MVX:1,KEEP_MVX:0,SAME_VALUE:0,MATCHED_PENDING_POLICY:1};
 assert.deepEqual(safeServerPreviewCounts({ok:true,serverRevalidated:true,writeAuthorized:false,commitAvailable:false,counts}),counts);
 assert.throws(()=>safeServerPreviewCounts({ok:true,serverRevalidated:false,writeAuthorized:false,commitAvailable:false,counts}));
 assert.throws(()=>safeServerPreviewCounts({ok:true,serverRevalidated:true,writeAuthorized:true,commitAvailable:false,counts}));
});
test('no prepared batch without valid opaque ID and disabled Commit',()=>{
 assert.deepEqual(safePreparedBatch({ok:true,prepared:false,candidate_count:0,writeAuthorized:false,commitAvailable:false}),{prepared:false,candidate_count:0});
 assert.throws(()=>safePreparedBatch({ok:true,prepared:true,candidate_count:1,writeAuthorized:false,commitAvailable:true,batch_id:'x',preview_sha256:h}));
 assert.deepEqual(safePreparedBatch({ok:true,prepared:true,candidate_count:1,writeAuthorized:false,commitAvailable:false,batch_id:'94b9d72c-740a-4eab-923b-bd3f1941c965',preview_sha256:h}),{prepared:true,candidate_count:1,batch_id:'94b9d72c-740a-4eab-923b-bd3f1941c965'});
});
test('only approved read-only/audit route paths are exported',()=>{
 assert.equal(SERVER_PREVIEW_PATH,'/api/admin/external-water-import/preview');
 assert.equal(SERVER_PREPARE_PATH,'/api/admin/external-water-import/prepare');
});
