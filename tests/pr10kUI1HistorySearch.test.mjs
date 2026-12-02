import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesWaterHistorySearch as match } from '../src/utils/waterReadingHistorySearch.mjs';
const rows = [
  {apartment_number:21,serial_number:'00121',submitted_by_name:'Anna'},
  {apartment_number:121,serial_number:'00123',submitted_by_name:'Juris'},
  {apartment_number:210,serial_number:'02100',submitted_by_name:'Ivan'},
];
test('21 matches apartment 21 only, never 121/210',()=>assert.deepEqual(rows.filter(r=>match(r,'21')).map(r=>r.apartment_number),[21]));
test('empty query returns all',()=>assert.equal(rows.filter(r=>match(r,'')).length,3));
test('whitespace around number keeps exactness',()=>assert.deepEqual(rows.filter(r=>match(r,'  21 ')).map(r=>r.apartment_number),[21]));
test('numeric serial requires explicit sn: prefix',()=>assert.deepEqual(rows.filter(r=>match(r,'sn:00123')).map(r=>r.apartment_number),[121]));
test('name search remains substring and case insensitive',()=>assert.deepEqual(rows.filter(r=>match(r,'iVAn')).map(r=>r.apartment_number),[210]));
test('empty sn prefix does not show all',()=>assert.equal(rows.filter(r=>match(r,'sn:')).length,0));
