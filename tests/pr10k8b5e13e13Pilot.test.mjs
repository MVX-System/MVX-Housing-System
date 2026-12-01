import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedGeneralCommitBatch,handleExternalWaterImportCommit} from '../src/utils/externalWaterImportCommitRoute.mjs';
export const make=(count=3,periodId=3)=>({
 request:{approved_ordinals:Array.from({length:count},(_,i)=>i),source:{period_id:periodId}},
 plan:{batch_id:'1c77f247-4081-4728-9dd2-17fd60a68f28',period_id:periodId,reading_date:'2026-10-31',selected_count:count},
 period:{id:periodId,period_year:2026,period_month:10,status:'closed'},
 dbSnapshot:{total_readings:37,month_readings:2,period_readings:4,resident_readings:2,external_readings:2},
 statements:[{sql:'INSERT INTO water_external_import_events(batch_id) VALUES (?)',params:['fake']}]});
test('generalized 1, 3 and 25 selected rows use dynamic D1 snapshots',()=>{
 for(const n of [1,3,25,500]){
  const gates=guardedGeneralCommitBatch(make(n));
  assert.deepEqual(gates[1].params,[37]);
  assert.deepEqual(gates[7].params,[37+n]);
  assert.deepEqual(gates[8].params,['2026-10',2+n]);
  assert.deepEqual(gates[9].params,[3,4+n]);
  assert.deepEqual(gates[10].params,[3,2]);
  assert.deepEqual(gates[11].params,[3,2+n]);
  assert.match(gates.at(-1).sql,/inserted_reading_id/);
 }
});
test('disabled TEST runtime gate denies before auth or D1 queries',async()=>{
 let calls=0;
 const ctx={request:new Request('https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'false',DB:{prepare(){calls++;throw Error('called')}}}};
 const r=await handleExternalWaterImportCommit(ctx,{requireAdmin(){calls++;throw Error('auth called')}});
 assert.equal(r.error,'external_import_commit_not_enabled'); assert.equal(calls,0);
});
