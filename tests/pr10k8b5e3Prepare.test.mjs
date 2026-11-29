import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServerPreparePlan,executeServerPreparePlan } from '../src/utils/externalWaterImportPrepareBatch.mjs';

const id='94b9d72c-740a-4eab-923b-bd3f1941c965';
const p={id:7,status:'closed',period_year:2026,period_month:10};
const makeRow=(overrides={})=>({source_row:20,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',reading_value:'101.005',source_notes:[],source_serial_origin:'TEXT',...overrides});
const meter=(overrides={})=>({meter_id:81,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',active:1,...overrides});
const previous=(overrides={})=>({meter_id:81,reading_value:100000,reading_date:'2026-09-30',reporting_period_id:6,status:'active',...overrides});
const args=(override={})=>({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow()]},period:p,meters:[meter()],readings:[previous()],actorId:19,batchId:id,...override});
const build=async x=>buildServerPreparePlan(args(x));

test('one candidate produces 1 batch + 1 item + 1 audit and no reading INSERT',async()=>{
 const r=await build();assert.equal(r.kind,'SERVER_PREPARE_PLAN');assert.deepEqual(r.candidate_ordinals,[0]);assert.equal(r.statements.length,3);
 assert.equal(r.writeAuthorized,false);assert.equal(r.readingDateDecided,false);
 assert.ok(r.statements.every(s=> !/INSERT INTO water_meter_readings/i.test(s.sql)));
 assert.equal(r.statements[1].params[2],81);assert.equal(r.statements[1].params[3],101005);
});
test('source ordinal is item position, not Excel worksheet row',async()=>{
 const r=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow(),makeRow({source_row:20,apartment_number:'SYN-102',serial_number:'SER-200',source_slot:'K1',type:'hot',reading_value:'0.000'})]},
 meters:[meter(),meter({meter_id:82,apartment_number:'SYN-102',serial_number:'SER-200',source_slot:'K1',type:'hot'})],readings:[previous(),previous({meter_id:82,reading_value:0})]});
 assert.deepEqual(r.candidate_ordinals,[0,1]);assert.deepEqual(r.statements.slice(1,3).map(s=>s.params[1]),[0,1]);
});
test('zero remains 0 milli, not blank',async()=>{
 const r=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow({reading_value:'0'})]},readings:[previous({reading_value:0})]});
 assert.equal(r.statements[1].params[3],0);
});
test('same value never stages an ADD',async()=>{
 const r=await build({readings:[previous(),{meter_id:81,reading_value:101005,reading_date:'2026-10-31',reporting_period_id:7,status:'active'}]});
 assert.equal(r.kind,'NO_APPROVABLE_ITEMS');assert.equal(r.counts.SAME_VALUE,1);
});
test('existing differing reading always wins, stages none',async()=>{
 const r=await build({readings:[previous(),{meter_id:81,reading_value:120000,reading_date:'2026-10-31',reporting_period_id:7,status:'active'}]});
 assert.equal(r.kind,'NO_APPROVABLE_ITEMS');assert.equal(r.counts.KEEP_MVX,1);
});
test('missing previous or negative consumption never stages',async()=>{
 for(const readings of [[],[previous({reading_value:200000})]]) { const r=await build({readings});assert.equal(r.kind,'NO_APPROVABLE_ITEMS');assert.equal(r.counts.HOLD_MVX,1); }
});
test('formula-backed serial and excessive precision held',async()=>{
 for(const row of [makeRow({source_serial_origin:'FORMULA_CACHE'}),makeRow({reading_value:'101.0009'})]){
  const r=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[row]}});
  assert.equal(r.kind,'NO_APPROVABLE_ITEMS');assert.equal(r.counts.HOLD_SOURCE,1);
 }
});
test('duplicate source identity cannot produce two candidates',async()=>{
 const r=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow(),makeRow({source_row:21})]}});
 assert.equal(r.kind,'NO_APPROVABLE_ITEMS');assert.equal(r.counts.HOLD_SOURCE,2);
});
test('admin identity is external to source body, not user-controlled',async()=>{
 await assert.rejects(build({actorId:null}),/VERIFIED_ADMIN_ID_REQUIRED/);
 const r=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow()],actorId:999}});
 assert.equal(r.statements[0].params[2],19);
});
test('mismatched source/authoritative period blocked',async()=>{
 await assert.rejects(build({input:{period_id:8,source_sha256:'a'.repeat(64),rows:[makeRow()]}}),/PERIOD_MISMATCH/);
 await assert.rejects(build({period:{...p,status:'finalized'}}),/SERVER_AUTHORITY_REQUIRED/);
});
test('canonical digest deterministic, changes with candidate reading',async()=>{
 const a=await build(), b=await build({batchId:'0d707cf6-7625-448b-8200-c6c5345b7e12'}), c=await build({input:{period_id:7,source_sha256:'a'.repeat(64),rows:[makeRow({reading_value:'101.006'})]}});
 assert.equal(a.preview_sha256,b.preview_sha256);assert.notEqual(a.preview_sha256,c.preview_sha256);
});
test('prepared SQL never contains raw apartment or serial identity',async()=>{
 const r=await build();const sqlJSON=JSON.stringify(r.statements);
 assert.ok(!sqlJSON.includes('SYN-101'));assert.ok(!sqlJSON.includes('SER-100'));assert.ok(!sqlJSON.includes('101.005'));
});
test('statements are bound once in one D1.batch, no individual .run',async()=>{
 const r=await build();let batch=0,run=0;
 const db={prepare(sql){return {bind(...values){return {sql,values,run(){run++}}}}},async batch(xs){batch++;assert.equal(xs.length,3);return xs.map(()=>({success:true}))}};
 await executeServerPreparePlan(db,r);assert.equal(batch,1);assert.equal(run,0);
});
test('no batch execution for unapprovable or invalid plan',async()=>{
 await assert.rejects(executeServerPreparePlan({},{}),/INVALID_PREPARE_EXECUTION/);
 const r=await build({readings:[]});await assert.rejects(executeServerPreparePlan({},r),/INVALID_PREPARE_EXECUTION/);
});
