import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedGeneralCommitBatch} from '../src/utils/externalWaterImportCommitRoute.mjs';
import {make} from './pr10k8b5e13e13Pilot.test.mjs';
test('reporting period ID and accounting month are obtained from trusted period, not fixed 7 or 3',()=>{
 const a=make(3,27);a.period.period_year=2027;a.period.period_month=2;a.plan.reading_date='2027-02-28';
 const g=guardedGeneralCommitBatch(a);
 assert.deepEqual(g[0].params,[27,2027,2]);assert.deepEqual(g[2].params,['2027-02',2]);
 assert.deepEqual(g[3].params,[27,4]);
});
test('rejects invalid counts, nonclosed period, mismatched source, forged snapshot, duplicate ordinals',()=>{
 const scenarios=[
  x=>x.plan.selected_count=0,
  x=>x.plan.selected_count=501,
  x=>x.request.approved_ordinals=[0,0,1],
  x=>x.request.source.period_id=7,
  x=>x.period.status='open',
  x=>x.plan.reading_date='2026-11-30',
  x=>x.plan.reading_date='2026-10-30',
  x=>x.dbSnapshot.total_readings=-1,
  x=>x.dbSnapshot.resident_readings=null,
  x=>x.statements=[]
 ];
 for(const edit of scenarios){const x=make();edit(x);assert.throws(()=>guardedGeneralCommitBatch(x),/GENERAL_COMMIT_SCOPE_OR_SNAPSHOT_INVALID/);}
});
test('unrelated resident rows are preserved by dynamic pre/post checks',()=>{
 const g=guardedGeneralCommitBatch(make(4,27));
 for(const i of [4,10]){
  assert.match(g[i].sql,/resident_portal/);assert.deepEqual(g[i].params,[27,2]);
 }
 const sql=g.map(x=>x.sql).join('\n');
 assert.doesNotMatch(sql,/id=34|id=35|2026-11-04/);
});
