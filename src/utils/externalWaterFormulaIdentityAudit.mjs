/** PR-10K.TEST-R19 — read-only identity evidence for external-formula serial caches.
 * This module NEVER clears source_notes, changes decisions, prepares batches, or authorizes writes.
 * The formula cache and user-provided source hash remain UNTRUSTED. Exact D1 registry matching
 * confirms *meter identity only*, not provenance of a formula or correctness of a reading.
 */
const FORMULA_NOTE='FORMULA_SERIAL_CACHE_REQUIRES_REVIEW';
const SLOT=/^[AK][123]$/;
const norm=v=>String(v??'').trim().normalize('NFC').toUpperCase();
const normType=v=>String(v??'').trim().toLowerCase();
const active=v=>v===true||v===1||v==='1';
const k=(apt,serial)=>`${apt}\u0000${serial}`;
const pos=(apt,slot)=>`${apt}\u0000${slot}`;
export const FORMULA_REVIEW_READ_ONLY=true;

/**
 * @param {Object[]} sourceRows  Client-parsed rows, all treated as untrusted.
 * @param {Object[]} meters  Authoritative meter registry read directly from D1.
 * @returns {Object} Aggregate counters and ordinal-only rows; never identifiers or readings.
 */
export function auditFormulaSerialIdentity({sourceRows,meters}={}){
  if(!Array.isArray(sourceRows)||sourceRows.length>1000||!Array.isArray(meters)||meters.length>5000)
    throw new TypeError('INVALID_INPUT_COLLECTIONS');
  const meterIndex=new Map();
  for(const m of meters){
    const apt=norm(m.apartment_number),serial=norm(m.serial_number);
    if(!apt||!serial)continue;
    const id=k(apt,serial),bucket=meterIndex.get(id)||[];
    bucket.push(m); meterIndex.set(id,bucket);
  }
  const sourcePosCounts=new Map(),sourceIdCounts=new Map();
  for(const row of sourceRows){
    if(!row||!Number.isSafeInteger(row.source_row)||row.source_row<1||
       typeof row.source_slot!=='string'||!Array.isArray(row.source_notes))throw new TypeError('INVALID_SOURCE_ROW');
    const apt=norm(row.apartment_number),slot=norm(row.source_slot),serial=norm(row.serial_number);
    if(apt&&slot){const id=pos(apt,slot);sourcePosCounts.set(id,(sourcePosCounts.get(id)||0)+1);}
    if(apt&&serial){const id=k(apt,serial);sourceIdCounts.set(id,(sourceIdCounts.get(id)||0)+1);}
  }
  const seenOrdinal=new Set(),reviewRows=[],counts={
    REGISTRY_IDENTITY_MATCH_ONLY:0,
    AMBIGUOUS_REGISTRY:0,
    NOT_FOUND:0,
    INACTIVE_OR_SLOT_MISMATCH:0,
    INCOMPLETE_OR_DUPLICATE_SOURCE:0,
    ORIGIN_INCONSISTENT:0
  };
  for(const row of sourceRows){
    const hasFormulaNote=row.source_notes.includes(FORMULA_NOTE);
    const hasFormulaOrigin=row.source_serial_origin==='FORMULA_CACHE';
    if(!hasFormulaNote&&!hasFormulaOrigin)continue;
    const slot=norm(row.source_slot),apt=norm(row.apartment_number),serial=norm(row.serial_number);
    const type=normType(row.type),ordinal=`${row.source_row}:${slot}`;
    if(seenOrdinal.has(ordinal))throw new TypeError('DUPLICATE_SOURCE_POSITION');
    seenOrdinal.add(ordinal);
    let status;
    if(!hasFormulaNote||!hasFormulaOrigin)status='ORIGIN_INCONSISTENT';
    else if(!apt||!serial||!SLOT.test(slot)||!['hot','cold'].includes(type)||
       (slot[0]==='A'?'cold':'hot')!==type||
       (sourcePosCounts.get(pos(apt,slot))||0)!==1||
       (sourceIdCounts.get(k(apt,serial))||0)!==1)
      status='INCOMPLETE_OR_DUPLICATE_SOURCE';
    else {
      const matches=meterIndex.get(k(apt,serial))||[];
      if(matches.length>1)status='AMBIGUOUS_REGISTRY';
      else if(!matches.length)status='NOT_FOUND';
      else {
        const meter=matches[0];
        status=active(meter.active)&&norm(meter.source_slot)===slot&&normType(meter.type)===type?
          'REGISTRY_IDENTITY_MATCH_ONLY':'INACTIVE_OR_SLOT_MISMATCH';
      }
    }
    counts[status]++;
    // Explicitly ordinal-only: source identity, registry ID, reading values and formula are excluded.
    reviewRows.push({source_row:row.source_row,source_slot:slot,identityEvidence:status,
      hasOtherSourceHolds:row.source_notes.some(n=>n!==FORMULA_NOTE),
      sourceUnverified:true,holdRemains:true,writeEligible:false});
  }
  return {mode:'FORMULA_SERIAL_IDENTITY_DIAGNOSTIC',sourceFileIndependentlyVerified:false,
    formulaCacheTrusted:false,writeAuthorized:false,prepareAvailable:false,commitAvailable:false,
    holdReleaseCount:0,counts,rows:reviewRows};
}
