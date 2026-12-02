/** PR-10K.UI.1: Exact numeric apartment lookup; safe text search elsewhere.
 * A numeric meter serial can still be searched explicitly as sn:12345.
 */
export function matchesWaterHistorySearch(row, rawInput) {
  const query = String(rawInput ?? '').trim().toLocaleLowerCase();
  if (!query) return true;
  if (/^\d+$/u.test(query)) {
    const apartment = String(row?.apartment_number ?? '').trim();
    // Apartment numbers are identifiers; exact text equality, never substring.
    return apartment === query;
  }
  if (query.startsWith('sn:')) {
    const serialQuery = query.slice(3).trim();
    return Boolean(serialQuery) && String(row?.serial_number ?? '').toLocaleLowerCase().includes(serialQuery);
  }
  const fields = [
    row?.apartment_number, row?.serial_number, row?.riser_code,
    row?.local_label, row?.submitted_by_name, row?.source_note,
    row?.correction_reason,
  ];
  return fields.some(value => String(value ?? '').toLocaleLowerCase().includes(query));
}
