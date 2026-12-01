import test from 'node:test';
import assert from 'node:assert/strict';
import {TEST_TWO_READING_PILOT,guardedTestPilotBatch,handleExternalWaterImportCommit} from '../src/utils/externalWaterImportCommitRoute.mjs';
const base=()=>({request:{approved_ordinals:[0,1],source:{period_id:7}},plan:{period_id:7,reading_date:'2026-10-31',selected_count:2},statements:[{sql:'INSERT INTO water_meter_readings(dummy) VALUES (1)',params:[]}]});
test('pilot pins exactly two October 2026 TEST readings',()=>{
 assert.equal(TEST_TWO_READING_PILOT.baseline_readings,35);
 const sql=guardedTestPilotBatch(base());
 assert.equal(sql.length,3);assert.deepEqual(sql[0].params,[35]);assert.deepEqual(sql[2].params,[37]);
 assert.match(sql[0].sql,/CASE WHEN/);assert.match(sql[2].sql,/json_extract/);
});
test('pilot rejects one selected, different month, or different source period',()=>{
 for(const c of [()=>{const x=base();x.request.approved_ordinals=[0];return x;},()=>{const x=base();x.plan.reading_date='2026-11-30';return x;},()=>{const x=base();x.request.source.period_id=8;return x;}])
  assert.throws(()=>guardedTestPilotBatch(c()),/TEST_PILOT_SCOPE_MISMATCH/);
});
test('runtime false denies before authentication or D1 access on TEST host',async()=>{
 let calls=0;
 const ctx={request:new Request('https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'false',DB:{prepare(){calls++;throw Error('called');},batch(){calls++;throw Error('called');}}}};
 const r=await handleExternalWaterImportCommit(ctx,{requireAdmin(){calls++;throw Error('called');}});
 assert.equal(r.error,'external_import_commit_not_enabled'); assert.equal(calls,0);
});
