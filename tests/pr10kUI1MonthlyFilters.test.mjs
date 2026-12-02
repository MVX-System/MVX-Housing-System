import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseApartmentNumberQuery, classifyApartmentReadings, filterMonthlyApartmentGroups } from '../src/utils/adminMonthlyReportFilters.mjs';
const rows=(...values)=>values.map(v=>v==null?{current_reading:null,status:'missing_current'}:{current_reading:v,status:'complete'});
const groups=[
 {apartment_number:1,apartment_section:1,apartment_floor:1,rows:rows(1,2)},
 {apartment_number:11,apartment_section:1,apartment_floor:3,rows:rows(1,null)},
 {apartment_number:101,apartment_section:2,apartment_floor:4,rows:rows(null,null)},
 {apartment_number:201,apartment_section:2,apartment_floor:5,rows:[{current_reading:100,status:'negative_consumption'}]},
];
test('number search matches 1, not 11 or 101',()=>assert.deepEqual(filterMonthlyApartmentGroups(groups,{query:'1'}).groups.map(x=>x.apartment_number),[1]));
test('list and ranges are exact',()=>assert.deepEqual(filterMonthlyApartmentGroups(groups,{query:'1,11,101-102'}).groups.map(x=>x.apartment_number),[1,11,101]));
test('bad query fails closed',()=>assert.equal(filterMonthlyApartmentGroups(groups,{query:'1x'}).valid,false));
test('range cannot explode',()=>assert.equal(parseApartmentNumberQuery('1-5000').valid,false));
test('section and floor use explicit DB metadata',()=>assert.deepEqual(filterMonthlyApartmentGroups(groups,{section:'2',floor:'4'}).groups.map(x=>x.apartment_number),[101]));
test('full vs partial vs none',()=>{
 for(const [status,expected] of [['complete',[1,201]],['partial',[11]],['none',[101]],['any',[1,11,201]],['attention',[11,101,201]]]) assert.deepEqual(filterMonthlyApartmentGroups(groups,{status}).groups.map(x=>x.apartment_number),expected);
});
test('anomalies need attention even with submitted reading',()=>assert.equal(classifyApartmentReadings(groups[3].rows).attention,true));
test('empty input keeps all',()=>assert.equal(filterMonthlyApartmentGroups(groups).groups.length,4));
