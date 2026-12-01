import test from 'node:test';
import assert from 'node:assert/strict';
import {buildServerPreparePlan} from '../src/utils/externalWaterImportPrepareBatch.mjs';
import {buildGuardedCommitFromD1,guardedCommitStatements,handleExternalWaterImportCommit}
  from '../src/utils/externalWaterImportCommitRoute.mjs';
const endpoint='https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit';
const source={period_id:7,source_sha256:'a'.repeat(64),rows:[{source_row:20,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',reading_value:'101.005',source_notes:[],source_serial_origin:'TEXT'}]};
const period={id:7,period_year:2026,period_month:10,status:'closed'};
const meters=[{meter_id:81,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',active:1}];
const readings=[{id:505,meter_id:81,reading_value:100000,reading_date:'2026-09-30',reporting_period_id:6,status:'active'}];
const batchId='1c77f247-4081-4728-9dd2-17fd60a68f28';
const actorId=19;
const timestamp='2026-12-01T06:55:22.000Z';
const requestContext=body=>({request:new Request(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env:{}});

test('route disabled by default before any authentication or D1 access',async()=>{
 let called=false;const ctx=requestContext({});ctx.env.DB={prepare(){called=true;throw Error('must not access');}};
 const result=await handleExternalWaterImportCommit(ctx,{requireAdmin(){called=true;throw Error('must not auth');}});
 assert.equal(result.error,'external_import_commit_not_enabled');assert.equal(called,false);
});
test('even with flag enabled PROD hostname cannot access authority',async()=>{
 const ctx=requestContext({});ctx.env.EXTERNAL_WATER_IMPORT_COMMIT_ENABLED='true';ctx.request=new Request('https://mvx-housing-api.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'});
 assert.equal((await handleExternalWaterImportCommit(ctx,{requireAdmin(){throw Error('must not auth');}})).error,'test_api_only');
});
test('unverified administrator identity and invalid source fail closed',async()=>{
 const ctx=requestContext({});ctx.env.EXTERNAL_WATER_IMPORT_COMMIT_ENABLED='true';
 assert.equal((await handleExternalWaterImportCommit(ctx,{requireAdmin:async()=>null})).error,'forbidden');
 ctx.env.DB={prepare(){throw Error('must not access');},batch:async()=>{}};
 assert.equal((await handleExternalWaterImportCommit(ctx,{requireAdmin:async()=>({user_id:19})})).error,'invalid_request');
});
test('server reconstructs month-end Commit statements from trusted D1, not browser',async()=>{
 const prepare=await buildServerPreparePlan({input:source,period,meters,readings,actorId,batchId});
 assert.equal(prepare.kind,'SERVER_PREPARE_PLAN');
 const staged=prepare.statements.slice(1,-1).map(s=>({source_ordinal:s.params[1],meter_id:s.params[2],reading_milli:s.params[3],state:s.params[4],reason_code:s.params[5],previous_reading_id:s.params[6],previous_reading_milli:s.params[7]}));
 const batch={batch_id:batchId,reporting_period_id:7,initiated_by:actorId,source_sha256:source.source_sha256,preview_sha256:prepare.preview_sha256,status:'prepared',source_positions:1,created_at:'2026-12-01T06:54:22.000Z'};
 const request={batch_id:batchId,preview_sha256:prepare.preview_sha256,approved_ordinals:[0],confirm:true,source};
 const db={prepare(sql){return {bind(){return this;},async first(){return sql.includes('FROM water_external_import_batches')?batch:period;},async all(){return {results:sql.includes('FROM water_external_import_items')?staged:sql.includes('FROM water_meters')?meters:readings};}}},async batch(){throw Error('must not execute');}};
 const result=await buildGuardedCommitFromD1({db,request,actorId,nowIso:timestamp});
 assert.equal(result.plan.reading_date,'2026-10-31');assert.equal(result.plan.selected_count,1);
 assert.ok(result.statements.length>result.plan.statements.length);
 assert.equal(result.statements.filter(s=>s.sql.includes('json_extract(')).length,result.statements.length-result.plan.statements.length);
 assert.ok(result.statements.some(s=>s.sql.includes('COUNT(*)=0 FROM water_meter_readings')));
 assert.ok(result.statements.some(s=>s.sql.includes('previous_reading_id')));
 assert.equal(result.statements.filter(s=>s.sql.includes('INSERT INTO water_meter_readings')).length,1);
 assert.ok(result.statements.some(s=>s.params.includes(100000)));
 assert.ok(result.statements.some(s=>s.params.includes(505)));
 assert.ok(result.statements.every(s=>!s.sql.includes('DROP TABLE')));
});
test('incorrect selected ordinal cannot be included in guarded SQL',()=>{
 const plan={kind:'OFFLINE_ATOMIC_PLAN',writeEnabled:false,selected_count:2,selected_ordinals:[0,1],
   batch_id:batchId,reading_date:'2026-10-31',statements:[]};
 assert.throws(()=>guardedCommitStatements({plan,batch:{source_positions:1},items:[],period,actorId}),/INVALID_SELECTED_ITEMS/);
});
