import test from 'node:test';
import assert from 'node:assert/strict';
import {TEST_TWO_READING_PILOT,guardedTestPilotBatch,handleExternalWaterImportCommit} from '../src/utils/externalWaterImportCommitRoute.mjs';
const base=()=>({request:{approved_ordinals:[0,1],source:{period_id:3}},plan:{period_id:3,reading_date:'2026-10-31',selected_count:2},period:{id:3,period_year:2026,period_month:10,status:'closed'},dbSnapshot:{total_readings:35,october_date_readings:0,october_period_readings:2,original_resident_readings:2},statements:[{sql:'INSERT INTO water_meter_readings(dummy) VALUES (1)',params:[]}]});
test('pilot pins two readings to October 2026 but not to a DB-specific period ID',()=>{
 assert.equal(TEST_TWO_READING_PILOT.approved_total_readings,35);
 assert.equal(TEST_TWO_READING_PILOT.period_id,undefined);
 const sql=guardedTestPilotBatch(base());
 assert.equal(sql.length,10);assert.deepEqual(sql[1].params,[35]);assert.deepEqual(sql[6].params,[37]);
 assert.match(sql[1].sql,/CASE WHEN/);assert.match(sql[6].sql,/json_extract/);
});
test('pilot rejects one selected, different month, or different source period',()=>{
 for(const c of [()=>{const x=base();x.request.approved_ordinals=[0];return x;},()=>{const x=base();x.plan.reading_date='2026-11-30';return x;},()=>{const x=base();x.request.source.period_id=7;return x;}])
  assert.throws(()=>guardedTestPilotBatch(c()),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
});
test('runtime false denies before authentication or D1 access on TEST host',async()=>{
 let calls=0;
 const ctx={request:new Request('https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'false',DB:{prepare(){calls++;throw Error('called');},batch(){calls++;throw Error('called');}}}};
 const r=await handleExternalWaterImportCommit(ctx,{requireAdmin(){calls++;throw Error('called');}});
 assert.equal(r.error,'external_import_commit_not_enabled'); assert.equal(calls,0);
});
