import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const u=readFileSync(new URL('../src/pages/UsersPage.jsx',import.meta.url),'utf8');
const h=readFileSync(new URL('../src/pages/WaterReadingsPage.jsx',import.meta.url),'utf8');
const m=readFileSync(new URL('../src/pages/AdminMonthlyReportPage.jsx',import.meta.url),'utf8');
const w=readFileSync(new URL('../worker.js',import.meta.url),'utf8');
function between(s,beg,end){const a=s.indexOf(beg);const b=s.indexOf(end,a+beg.length);assert.ok(a>=0&&b>a,`${beg}..${end}`);return s.slice(a,b)}
test('user table has no action column or buttons in rows',()=>{
 const t=between(u,'className="users-table"','className="users-mobile-list"');
 assert.ok(!t.includes('<th>{text.actions}</th>'));
 assert.ok(!t.includes('<button'));
 assert.ok(t.includes('onDoubleClick='));
 assert.ok(t.includes("event.key === 'Enter'"));
});
test('mobile user cards have no buttons and open with tap',()=>{
 const t=between(u,'className="users-mobile-list"','open={\n          showCreateUser');
 assert.ok(!t.includes('<button'));
 assert.ok(t.includes('onClick='));
});
test('detail modal contains all three actions and current user information',()=>{
 const t=between(u,'text.userInformation','text.roleManagementTitle\n');
 assert.ok(t.includes('{text.edit}'));
 assert.ok(t.includes('{text.manageRoles}'));
 assert.ok(t.includes('{text.assignmentTitle}'));
 assert.ok(t.includes('label={text.apartments}'));
 assert.ok(t.includes('label={text.email}'));
});
test('history uses exact-filter helper and retains other filters',()=>{
 assert.ok(h.includes('matchesWaterHistorySearch(row, filter.search)'));
 for (const tag of ['filter.period','filter.status','filter.source','filter.type']) assert.ok(h.includes(tag));
});
test('monthly report has status, number, section, floor and accordion',()=>{
 for(const tag of ['attentionPanelExpanded','apartmentStatusFilter','apartmentNumberQuery','apartmentSectionFilter','apartmentFloorFilter','filterMonthlyApartmentGroups']) assert.ok(m.includes(tag));
 for(const tag of ['a.section AS apartment_section','a.floor AS apartment_floor']) assert.ok(w.includes(tag));
});
