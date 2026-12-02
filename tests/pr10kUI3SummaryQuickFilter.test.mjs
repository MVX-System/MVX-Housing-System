import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(process.env.MVX_UI_SOURCE_ROOT || process.cwd());
const page = fs.readFileSync(path.join(root, 'src/pages/AdminMonthlyReportPage.jsx'), 'utf8');
const helper = await import(pathToFileURL(path.join(root, 'src/utils/adminMonthlyReportFilters.mjs')).href);
const makeRows = (...current) => current.map(value => value === null
  ? { current_reading: null, status: 'missing_current' }
  : { current_reading: value, status: 'complete' });
const groups = [
  { apartment_number: 1, rows: makeRows(0, 100) },
  { apartment_number: 2, rows: makeRows(11, null) },
  { apartment_number: 3, rows: makeRows(null, null) },
  { apartment_number: 4, rows: [{ current_reading: 14, status: 'negative_consumption' }] },
];
const nums = status => helper.filterMonthlyApartmentGroups(groups, { status }).groups.map(g => g.apartment_number);
test('all five fast filter criteria have exact, overlapping meaning', () => {
  assert.deepEqual(nums('any'), [1,2,4]);
  assert.deepEqual(nums('complete'), [1,4]);
  assert.deepEqual(nums('partial'), [2]);
  assert.deepEqual(nums('none'), [3]);
  assert.deepEqual(nums('missing'), [2,3]);
});
test('missing means a missing current reading; not anomaly-only attention', () => {
  assert.equal(helper.classifyApartmentReadings(groups[3].rows).attention, true);
  assert.equal(helper.classifyApartmentReadings(groups[3].rows).missing, false);
  assert.deepEqual(nums('attention'), [2,3,4]);
});
test('explicit zero is a submitted reading, not a missing reading', () => {
  assert.equal(helper.classifyApartmentReadings(makeRows(0)).complete,true);
  assert.equal(helper.classifyApartmentReadings(makeRows(0)).missing,false);
});
test('only the five apartments summary metrics have filterStatus props', () => {
  const expected = new Map([
    ['apartmentsAny','any'], ['apartmentsSubmitted','complete'], ['apartmentsPartial','partial'],
    ['apartmentsNone','none'], ['apartmentsMissing','missing']
  ]);
  for(const [label,status] of expected)
    assert.match(page,new RegExp(`label: text\\.${label},\\s*filterStatus: "${status}"`));
  assert.equal((page.match(/filterStatus: "/g)||[]).length,5);
  assert.match(page,/onItemDoubleClick=\{applyCoverageQuickFilter\}/);
  assert.match(page,/activeFilter=\{apartmentStatusFilter\}/);
});
test('double click activates row; Enter/Space keyboard activation works', () => {
  assert.match(page,/onDoubleClick=\{item\.filterStatus && onItemDoubleClick/);
  assert.match(page,/onKeyDown=\{item\.filterStatus && onItemDoubleClick/);
  assert.match(page,/event\.key === 'Enter' \|\| event\.key === ' '/);
  assert.match(page,/role=\{item\.filterStatus && onItemDoubleClick \? 'button'/);
  assert.match(page,/aria-pressed=\{/);
});
test('quick filter resets old constraints and toggles on second invocation',()=>{
  assert.match(page,/const next = apartmentStatusFilter === status \? 'all' : status/);
  assert.match(page,/setApartmentStatusFilter\(next\);\s*setApartmentNumberQuery\(''\);\s*setApartmentSectionFilter\(''\);\s*setApartmentFloorFilter\(''\)/);
  assert.match(page,/mvx-monthly-apartment-details/);
  assert.match(page,/scrollIntoView\(\{/);
});
test('current active filter is visible even while accordion is collapsed and can be reset',()=>{
  assert.match(page,/UI\.3: show selection even while apartment filters are collapsed/);
  assert.match(page,/\{apartmentStatusFilter !== 'all' && \(/);
  assert.match(page,/\[filterPanelExpanded, setFilterPanelExpanded\] = useState\(false\)/);
  assert.match(page,/\['missing',text\.uiFilterMissing\]/);
});
test('localized labels, stable XLSX and isolated import procedures',()=>{
  for(const label of ['uiQuickFilterActive: "Quick filter"','uiQuickFilterActive: "Ātrais filtrs"','uiQuickFilterActive: "Быстрый фильтр"']) assert.ok(page.includes(label));
  assert.match(page,/handleDownloadXlsx/);
  assert.match(page,/importDialogOpen &&/);
  assert.match(page,/\[attentionPanelExpanded, setAttentionPanelExpanded\] = useState\(false\)/);
  assert.match(page,/\{filteredApartmentGroups\.map\(/);
});
