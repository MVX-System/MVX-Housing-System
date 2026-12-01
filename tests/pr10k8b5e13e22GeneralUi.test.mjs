import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../src/components/ExternalWaterImportPreview.jsx',import.meta.url),'utf8');
test('browser approval accepts a nonempty selected subset and demands dynamic phrase',()=>{
 assert.match(src,/`COMMIT TEST \$\{selectionDraft\.selected_count\}`/);
 assert.match(src,/selectionDraft\.selected_count<1/);
 assert.match(src,/result\?\.inserted_count!==selectionDraft\.selected_count/);
 assert.doesNotMatch(src,/selected_count!==2|COMMIT TEST 2|reading_date!=='2026-10-31'/);
});
test('original XLSX is still selected per user and never hardcodes a disk path',()=>{
 assert.match(src,/type="file"/);assert.match(src,/MVX-TEST-/);assert.doesNotMatch(src,/\/Users\/jevgenijs\/|sourceFilePath =/);
});
