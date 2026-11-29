import test from 'node:test';
import assert from 'node:assert/strict';
import {handleExternalPrepare,registerExternalWaterImportPrepareRoute} from '../src/utils/externalWaterImportPrepareRoute.mjs';
const endpoint='https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/prepare';
const row=(overrides={})=>({source_row:20,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',reading_value:'101.005',source_notes:[],source_serial_origin:'TEXT',...overrides});
const body=(overrides={})=>({period_id:7,source_sha256:'a'.repeat(64),rows:[row()],...overrides});
function fixture({endpointUrl=endpoint, identity={user_id:19},status='closed', meterActive=1, existing=[], prior=100000, readBody=body()}={}){
 const queries=[];let batches=0;let statementTexts=[];
 const DB={prepare(sql){queries.push(sql);return {bind(...params){return this;},async first(){return {id:7,period_year:2026,period_month:10,status}},async all(){
 if(sql.includes('FROM water_meters')) return {results:[{meter_id:81,apartment_number:'SYN-101',serial_number:'SER-100',source_slot:'A1',type:'cold',active:meterActive}]};
 return {results:[{meter_id:81,reading_value:prior,reading_date:'2026-09-30',reporting_period_id:6,status:'active'},...existing]};}}}, async batch(xs){batches++;statementTexts=xs.map(x=>x.sql);return xs.map(()=>({success:true}))}};
 const request=new Request(endpointUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(readBody)});
 const ctx={request,env:{DB}},Auth={requireAdmin:async()=>identity};
 return {ctx,Auth,getBatches:()=>batches,getSQL:()=>queries,getStatementTexts:()=>statementTexts};
}
test('authenticated TEST prepare persists audit-only plan',async()=>{const f=fixture();const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.ok,true);assert.equal(r.prepared,true);assert.equal(r.candidate_count,1);assert.equal(r.commitAvailable,false);assert.equal(r.writeAuthorized,false);assert.equal(f.getBatches(),1);assert.ok(f.getStatementTexts().every(s=>!/INSERT\s+INTO\s+water_meter_readings/i.test(s)));});
test('anonymous denied before reading D1',async()=>{const f=fixture({identity:null});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.error,'forbidden');assert.equal(f.getBatches(),0);assert.equal(f.getSQL().length,0);});
test('PROD hostname is blocked even for admin',async()=>{const f=fixture({endpointUrl:'https://mvx-housing-api.mvx-system.workers.dev/api/admin/external-water-import/prepare'});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.error,'test_api_only');assert.equal(f.getBatches(),0);});
test('admin user_id must come from verified session',async()=>{const f=fixture({identity:{id:19}});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.error,'verified_admin_identity_missing');assert.equal(f.getBatches(),0);});
test('only closed periods can prepare',async()=>{const f=fixture({status:'open'});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.error,'period_not_closed');assert.equal(f.getBatches(),0);});
test('formula backed serial never prepares audit batch',async()=>{const f=fixture({readBody:body({rows:[row({source_serial_origin:'FORMULA_CACHE'})]})});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.ok,true);assert.equal(r.prepared,false);assert.equal(r.candidate_count,0);assert.equal(f.getBatches(),0);});
test('prior reading higher than source returns no candidates',async()=>{const f=fixture({prior:200000});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.ok,true);assert.equal(r.prepared,false);assert.equal(f.getBatches(),0);});
test('existing reading always prevents new prepare',async()=>{const f=fixture({existing:[{meter_id:81,reading_value:101005,reading_date:'2026-10-31',reporting_period_id:7,status:'active'}]});const r=await handleExternalPrepare(f.ctx,f.Auth);assert.equal(r.ok,true);assert.equal(r.prepared,false);assert.equal(f.getBatches(),0);});
test('route registered exactly once for POST prepare',()=>{const calls=[];registerExternalWaterImportPrepareRoute({Router:{register:(...args)=>calls.push(args)},Auth:{}});assert.equal(calls.length,1);assert.deepEqual(calls[0].slice(0,2),['POST','/api/admin/external-water-import/prepare']);});
