/** PR-10K.8B5B - pure preliminary server-side policy. NOT an API route.
 * All inputs from API require independent server-side schema+auth validation.
 * This function NEVER authorizes writes solely from a client preview.
 */
export function assessServerRow({source, meter, period, existing, previous, sourceNotes = []}) {
  const hold = reason => ({decision: 'HOLD', reason, approved: false});
  if (!source || !period || !Number.isSafeInteger(Number(period.id))) return hold('INVALID_PERIOD');
  if (sourceNotes.length) return hold('SOURCE_REQUIRES_REVIEW');
  if (!Number.isSafeInteger(source.reading_milli) || source.reading_milli < 0) return hold('INVALID_VALUE');
  if (!meter) return hold('METER_NOT_FOUND');
  if (String(source.apartment_number).trim().toUpperCase() !== String(meter.apartment_number).trim().toUpperCase()
    || String(source.serial_number).trim().toUpperCase() !== String(meter.serial_number).trim().toUpperCase()
    || source.source_slot !== meter.source_slot || source.type !== meter.type) return hold('METER_IDENTITY_MISMATCH');
  if (Number(meter.active) !== 1) return hold('INACTIVE_METER_REQUIRES_SEPARATE_REVIEW');
  if (Array.isArray(existing) && existing.length) {
    return {decision: existing.some(r => Number(r.reading_value) === source.reading_milli) ? 'SAME_VALUE' : 'KEEP_MVX', reason:'EXISTING_READINGS_TAKE_PRIORITY', approved:false};
  }
  if (previous === null || !Number.isSafeInteger(previous)) return hold('PREVIOUS_READING_MISSING');
  if (source.reading_milli < previous) return hold('NEGATIVE_CONSUMPTION');
  // No threshold is approved yet: server cannot automatically authorize ADD.
  return {decision: 'PENDING_ADMIN_APPROVAL', reason: 'SERVER_REVALIDATION_AND_MANUAL_APPROVAL_REQUIRED', approved:false,
    consumption_milli: source.reading_milli - previous};
}

export function validateCommitRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('INVALID_BODY');
  if (!/^[a-f0-9-]{36}$/i.test(String(body.batch_id || ''))) throw new TypeError('INVALID_BATCH_ID');
  if (!/^[a-f0-9]{64}$/i.test(String(body.preview_sha256 || ''))) throw new TypeError('INVALID_PREVIEW_DIGEST');
  if (body.confirm !== true) throw new TypeError('EXPLICIT_CONFIRMATION_REQUIRED');
  return {batch_id: body.batch_id, preview_sha256: body.preview_sha256, confirmed: true};
}
