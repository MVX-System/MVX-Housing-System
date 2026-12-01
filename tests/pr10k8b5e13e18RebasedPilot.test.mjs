import test from 'node:test';
import assert from 'node:assert/strict';
import {TEST_TWO_READING_PILOT,guardedTestPilotBatch,handleExternalWaterImportCommit} from '../src/utils/externalWaterImportCommitRoute.mjs';
const base=(id=3)=>({
 request:{approved_ordinals:[0,1],source:{period_id:id}},
 plan:{period_id:id,reading_date:'2026-10-31',selected_count:2},
 period:{id,period_year:2026,period_month:10,status:'closed'},
 dbSnapshot:{total_readings:35,october_date_readings:0,october_period_readings:2,original_resident_readings:2},
 statements:[{sql:'INSERT INTO water_meter_readings(dummy) VALUES (1)',params:[]}]
});
test('current TEST October period id=3 is accepted without hardcoding it',()=>{
 const s=guardedTestPilotBatch(base(3));
 assert.equal(TEST_TWO_READING_PILOT.period_id,undefined);
 assert.equal(s.length,10);
 assert.deepEqual(s[0].params,[3,2026,10]);
 assert.deepEqual(s[1].params,[35]);
 assert.deepEqual(s[2].params,[0]);
 assert.deepEqual(s[3].params,[2,3]);
 assert.deepEqual(s[4].params,[3,'2026-11-04T09:34:40.549Z']);
 assert.deepEqual(s[6].params,[37]);
 assert.deepEqual(s[7].params,[2]);
 assert.deepEqual(s[8].params,[4,3]);
 assert.deepEqual(s[9].params,[3,'2026-11-04T09:34:40.549Z']);
});
test('another TEST DB id is allowed only with matching trusted October period',()=>{
 const s=guardedTestPilotBatch(base(27));
 assert.deepEqual(s[0].params,[27,2026,10]);
});
test('a wrong request period id is blocked despite valid October period',()=>{
 const c=base();c.request.source.period_id=7;
 assert.throws(()=>guardedTestPilotBatch(c),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
});
test('wrong year or month and non-closed period fail closed',()=>{
 for(const field of ['period_year','period_month','status']){
  const c=base();c.period[field]= field==='status'?'open':field==='period_year'?2027:11;
  assert.throws(()=>guardedTestPilotBatch(c),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
 }
});
test('stale total, preexisting October readings and invalid snapshots fail closed',()=>{
 for(const value of [34,36,37,null]){
  const c=base();c.dbSnapshot.total_readings=value;
  assert.throws(()=>guardedTestPilotBatch(c),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
 }
 for(const [field,v] of [['october_date_readings',1],['october_period_readings',1],['original_resident_readings',1]]){
 const c=base();c.dbSnapshot[field]=v;assert.throws(()=>guardedTestPilotBatch(c),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
 }
});
test('only two selections and exact accounting date are accepted',()=>{
 for(const edit of [c=>c.request.approved_ordinals.pop(),c=>c.plan.selected_count=1,c=>c.plan.reading_date='2026-10-30']){
  const c=base();edit(c);
  assert.throws(()=>guardedTestPilotBatch(c),/TEST_PILOT_SCOPE_OR_BASELINE_CHANGED/);
 }
});
test('runtime gate denies before authentication, SQL or D1 batch even in TEST',async()=>{
 let calls=0;
 const ctx={request:new Request('https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'false',DB:{prepare(){calls++;throw Error('SQL called');},batch(){calls++;throw Error('batch called');}}}};
 const result=await handleExternalWaterImportCommit(ctx,{requireAdmin(){calls++;throw Error('auth called');}});
 assert.equal(result.error,'external_import_commit_not_enabled');assert.equal(calls,0);
});
