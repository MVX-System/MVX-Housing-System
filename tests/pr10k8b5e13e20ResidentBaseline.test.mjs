import test from 'node:test';
import assert from 'node:assert/strict';
import {TEST_TWO_READING_PILOT,guardedTestPilotBatch} from '../src/utils/externalWaterImportCommitRoute.mjs';
const base=()=>({
 request:{approved_ordinals:[0,1],source:{period_id:3}},
 plan:{period_id:3,reading_date:'2026-10-31',selected_count:2},
 period:{id:3,period_year:2026,period_month:10,status:'closed'},
 dbSnapshot:{total_readings:35,october_date_readings:0,october_period_readings:2,original_resident_readings:2},
 statements:[{sql:'INSERT INTO water_meter_readings(dummy) VALUES (1)',params:[]}]
});
test('pilot explicitly distinguishes accounting month from reporting period',()=>{
 assert.equal(TEST_TWO_READING_PILOT.approved_october_date_readings,0);
 assert.equal(TEST_TWO_READING_PILOT.approved_october_period_readings,2);
 const gates=guardedTestPilotBatch(base());
 assert.equal(gates.length,10);
 assert.match(gates[2].sql,/substr\(reading_date,1,7\)='2026-10'/);
 assert.doesNotMatch(gates[2].sql,/reporting_period_id/);
 assert.match(gates[3].sql,/reporting_period_id=\?/);
 assert.deepEqual(gates[3].params,[2,3]);
 assert.deepEqual(gates[8].params,[4,3]);
});
test('the existing two resident readings are pinned before and after the batch writes',()=>{
 const gates=guardedTestPilotBatch(base());
 for(const n of [4,9]){
  assert.match(gates[n].sql,/id=34 AND meter_id=1/);
  assert.match(gates[n].sql,/id=35 AND meter_id=2/);
  assert.match(gates[n].sql,/submission_source='resident_portal'/);
  assert.deepEqual(gates[n].params,[3,'2026-11-04T09:34:40.549Z']);
 }
});
test('the pilot fails closed when any resident or month counter deviates',()=>{
 for(const k of ['total_readings','october_date_readings','october_period_readings','original_resident_readings']){
  const p=base();p.dbSnapshot[k]=100;
  assert.throws(()=>guardedTestPilotBatch(p),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
 }
});
test('pilot no longer uses combined period OR accounting date count',()=>{
 const sql=guardedTestPilotBatch(base()).map(x=>x.sql).join('\n');
 assert.doesNotMatch(sql,/reporting_period_id=\? OR substr\(reading_date/);
});
