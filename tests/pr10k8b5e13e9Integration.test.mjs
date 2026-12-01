import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleExternalCommit, registerExternalWaterImportRoutes, EXTERNAL_COMMIT_ROUTE_APPROVED }
  from '../src/utils/externalWaterImportServer.mjs';
import {registerExternalWaterImportCommitRoute,handleExternalWaterImportCommit}
  from '../src/utils/externalWaterImportCommitRoute.mjs';

const worker=readFileSync(new URL('../worker.js',import.meta.url),'utf8');

test('hard-disabled in source regardless of runtime environment or request body',async()=>{
 assert.equal(EXTERNAL_COMMIT_ROUTE_APPROVED,false);
 let accesses=0;
 const fake={request:new Request('https://mvx-housing-api-test.mvx-system.workers.dev/api/admin/external-water-import/commit',
   {method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'true',DB:{prepare(){accesses++;throw Error('D1 called');},batch(){accesses++;throw Error('D1 called');}}}};
 const auth={requireAdmin(){accesses++;throw Error('auth called');}};
 const r=await handleExternalCommit(fake,auth);
 assert.equal(r.error,'external_import_commit_not_enabled');
 assert.equal(r.writeAuthorized,false);assert.equal(accesses,0);
});
test('only one actual Worker registration of /commit',()=>{
 const registered=[];
 registerExternalWaterImportRoutes({Router:{register(method,path,fn){registered.push({method,path,fn});}},Auth:{}});
 assert.equal(registered.filter(r=>r.path==='/api/admin/external-water-import/commit').length,1);
 assert.equal(registered.find(r=>r.path==='/api/admin/external-water-import/commit').method,'POST');
 assert.equal((worker.match(/registerExternalWaterImportRoutes\s*\(/g)||[]).length,1);
 assert.equal((worker.match(/registerExternalWaterImportCommitRoute\s*\(/g)||[]).length,0);
 assert.equal((worker.match(/externalWaterImportCommitRoute\.mjs/g)||[]).length,0);
 assert.equal(typeof registerExternalWaterImportCommitRoute,'function');
 assert.equal(typeof handleExternalWaterImportCommit,'function');
});
test('TEST commit gate cannot be turned on by env config',async()=>{
 const fake={request:new Request('https://mvx-housing-api.mvx-system.workers.dev/api/admin/external-water-import/commit',
   {method:'POST',body:'{}'}),env:{EXTERNAL_WATER_IMPORT_COMMIT_ENABLED:'true'}};
 assert.equal((await handleExternalCommit(fake,{requireAdmin(){throw Error('must not call')}})).writeAuthorized,false);
});
