/** PR-10K.8B5E.13B — approved month-end accounting date for external Excel.
 * Pure offline adapter. This does not register a Worker route or execute SQL.
 * read_date derives only from authenticated Worker D1 reporting period.
 */
import {buildOfflineCommitCandidate} from './externalWaterImportCommitCandidate.mjs';
export const EXTERNAL_MONTH_END_DATE_POLICY_APPROVED = true;
export const POLICY_SCOPE = 'external_excel_monthly_only';
function reject(code){throw new Error(code);}
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
function daysInMonth(year,month){
  if(month===2)return (year%4===0&&(year%100!==0||year%400===0))?29:28;
  return [4,6,9,11].includes(month)?30:31;
}
export function externalExcelReadingDateFromPeriod(period){
  if(!period||typeof period!=='object'||Array.isArray(period)||period.status!=='closed')
    reject('SERVER_CLOSED_PERIOD_REQUIRED');
  // Year and month are D1 authority, never source workbook, client or display locale.
  const year=period.period_year,month=period.period_month;
  if(!Number.isSafeInteger(year)||year<1||year>9999||!Number.isSafeInteger(month)||month<1||month>12||
    !Number.isSafeInteger(period.id)||period.id<=0)reject('INVALID_AUTHORITY_PERIOD');
  return `${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(daysInMonth(year,month)).padStart(2,'0')}`;
}
/** Caller must provide authenticated and freshly queried D1 context.
 * The browser may not supply reading_date or policy flags, even with correct values.
 */
export async function buildMonthEndOnlyOfflineCommitPlan(context){
  if(!context||typeof context!=='object'||Array.isArray(context)||!context.request||
     typeof context.request!=='object'||Array.isArray(context.request))reject('INVALID_REQUEST');
  if(own(context.request,'reading_date'))reject('CLIENT_READING_DATE_FORBIDDEN');
  const derived=externalExcelReadingDateFromPeriod(context.period);
  return buildOfflineCommitCandidate({...context,
    request:{...context.request,reading_date:derived}, approvedDatePolicy:true});
}
