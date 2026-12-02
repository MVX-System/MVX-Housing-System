/** PR-10K.8B5E.13E.4 — read-only selection contract for future Commit.
 * Browser-only pure functions. No HTTP, API, D1 access or live release gate.
 * An eventual Commit must recheck the selected rows against TEST D1 and audit.
 */
import {parseApproval} from './externalWaterImportCommitCandidate.mjs';
const SHA=/^[a-f0-9]{64}$/i;
const UUID=/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const reject=code=>{throw new Error(code);};
function isInt(v){return Number.isSafeInteger(v)&&v>=0;}
function validReview(review){
 if(!review||review.writeEnabled!==false||review.commitEnabled!==false||
    !UUID.test(review.batch_id??'')||!SHA.test(review.preview_sha256??'')||
    !Number.isSafeInteger(review.period_id)||review.period_id<=0||
    !/^\d{4}-\d\d-\d\d$/.test(review.reading_date??'')||
    !Array.isArray(review.candidates)||review.candidates.length!==review.candidate_count||
    review.candidates.length>500)reject('UNVERIFIED_ADMIN_REVIEW');
 const ids=new Set();
 for(const c of review.candidates){
   if(!isInt(c.source_ordinal)||ids.has(c.source_ordinal)||!isInt(c.consumption_milli)||
      typeof c.consumption_m3!=='string'||c.consumption_m3!==fmt(c.consumption_milli))reject('INVALID_REVIEW_CANDIDATES');
   ids.add(c.source_ordinal);
 }
 return ids;
}
function fmt(milli){return `${Math.floor(milli/1000)}.${String(milli%1000).padStart(3,'0')}`;}
function selected(review,ordinals){
 const eligible=validReview(review);
 if(!Array.isArray(ordinals)||ordinals.length>500||ordinals.some(x=>!isInt(x)||!eligible.has(x))||
    new Set(ordinals).size!==ordinals.length)reject('INVALID_SELECTION');
 return [...ordinals].sort((a,b)=>a-b);
}
export function toggleReadOnlySelection(review,previous,ordinal,checked){
 const ordinals=selected(review,previous);
 if(!isInt(ordinal)||!review.candidates.some(c=>c.source_ordinal===ordinal)||typeof checked!=='boolean')
   reject('NON_APPROVABLE_SELECTION');
 return selected(review,checked?[...new Set([...ordinals,ordinal])]:ordinals.filter(x=>x!==ordinal));
}
/** An administrator can inspect exactly the selected readings without creating an approval. */
export function summarizeUnsubmittedSelection(review,ordinals){
 const chosen=selected(review,ordinals),wanted=new Set(chosen);
 const total=review.candidates.filter(c=>wanted.has(c.source_ordinal)).reduce((acc,c)=>{
  const n=acc+c.consumption_milli;
  if(!Number.isSafeInteger(n))reject('CONSUMPTION_SUM_OVERFLOW');
  return n;
 },0);
 return Object.freeze({kind:'UNSUBMITTED_SELECTION_DRAFT',writeAuthorized:false,committed:false,
   batch_id:review.batch_id,preview_sha256:review.preview_sha256,reading_date:review.reading_date,
   approved_ordinals:Object.freeze(chosen),selected_count:chosen.length,candidate_count:review.candidate_count,
   total_consumption_milli:total,total_consumption_m3:fmt(total)});
}
/** Offline ONLY. This future wire request is never used by the published UI.
 * A future release must require an independent explicit user confirmation, and the
 * TEST Worker must reject stale or forged inputs after reading authoritative D1.
 */
export function buildExplicitApprovalRequestOffline({review,ordinals,source,confirmed}){
 if(confirmed!==true)reject('EXPLICIT_CONFIRMATION_REQUIRED');
 const draft=summarizeUnsubmittedSelection(review,ordinals);
 if(draft.selected_count<1)reject('EMPTY_SELECTION');
 if(!source||Number(source.period_id)!==review.period_id||!SHA.test(source.source_sha256??''))
  reject('SOURCE_PERIOD_OR_HASH_INVALID');
 const payload={batch_id:review.batch_id,preview_sha256:review.preview_sha256,
   approved_ordinals:[...draft.approved_ordinals],confirm:true,source};
 // The existing strict server contract must accept exactly this shape.
 parseApproval({...payload,reading_date:review.reading_date});
 return Object.freeze(payload);
}
