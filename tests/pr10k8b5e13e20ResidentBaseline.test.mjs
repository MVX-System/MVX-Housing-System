import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedGeneralCommitBatch,buildGuardedCommitFromD1,handleExternalWaterImportCommit} from '../src/utils/externalWaterImportCommitRoute.mjs';
import {make} from './pr10k8b5e13e13Pilot.test.mjs';
test('partial selection preserves unrelated existing readings and HOLD (no UPDATE water_meter_readings)',()=>{
 const g=guardedGeneralCommitBatch(make(1));
 assert.equal(g.filter(x=>x.sql.startsWith('INSERT INTO')).length,1);
 assert.doesNotMatch(g.map(x=>x.sql).join('\n'),/UPDATE water_meter_readings|DELETE FROM water_meter_readings/);
 assert.deepEqual(g[7].params,[38]);
});
test('existing external readings are counted, but do not prevent new different-meter candidates',()=>{
 const x=make(3);x.dbSnapshot.external_readings=10;
 const g=guardedGeneralCommitBatch(x);
 assert.deepEqual(g[5].params,[3,10]);assert.deepEqual(g[11].params,[3,13]);
});
test('PROD host is denied even when TEST runtime flag is enabled',async()=>{
 let accessed=0;
 const ctx={request:new Request('https://mvx-housing-api.mvx-system.workers.dev/api/admin/external-water-import/commit',{method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'true'}};
 const r=await handleExternalWaterImportCommit(ctx,{requireAdmin(){accessed++}});
 assert.equal(r.error,'test_api_only');assert.equal(accessed,0);
});
