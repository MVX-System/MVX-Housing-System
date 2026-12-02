// PR-10K.UI.1 — pure, read-only monthly report UI selectors.
// IDs and apartment numbers are exact identifiers, never substring matches.
export function parseApartmentNumberQuery(input, maxRange = 500) {
  const query = String(input ?? '').trim();
  if (!query) return { valid: true, numbers: null };
  const numbers = new Set();
  const parts = query.split(/[,;\s]+/).filter(Boolean);
  for (const rawPart of parts) {
    const part = rawPart.replace(/^#/, '');
    const match = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(part);
    if (!match) return { valid: false, numbers: new Set() };
    const first = Number(match[1]);
    const last = match[2] == null ? first : Number(match[2]);
    if (!Number.isSafeInteger(first) || first <= 0 || !Number.isSafeInteger(last)
        || last < first || last - first > maxRange) {
      return { valid: false, numbers: new Set() };
    }
    for (let number = first; number <= last; number++) numbers.add(String(number));
  }
  return { valid: true, numbers };
}

export function classifyApartmentReadings(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const submitted = list.filter(row => row.current_reading !== null && row.current_reading !== undefined).length;
  const hasProblem = list.some(row => row.status && row.status !== 'complete');
  return {
    total: list.length,
    submitted,
    none: submitted === 0,
    complete: list.length > 0 && submitted === list.length,
    partial: submitted > 0 && submitted < list.length,
    missing: list.length > 0 && submitted < list.length,
    any: submitted > 0,
    attention: hasProblem || submitted < list.length,
  };
}

export function filterMonthlyApartmentGroups(groups, options = {}) {
  const parsed = parseApartmentNumberQuery(options.query);
  if (!parsed.valid) return { valid: false, groups: [] };
  const targetSection = String(options.section ?? '').trim();
  const targetFloor = String(options.floor ?? '').trim();
  const status = options.status || 'all';
  const out = (groups || []).filter(group => {
    const number = String(Number(group.apartment_number));
    if (parsed.numbers && !parsed.numbers.has(number)) return false;
    if (targetSection && String(group.apartment_section ?? '').trim() !== targetSection) return false;
    if (targetFloor && String(group.apartment_floor ?? '').trim() !== targetFloor) return false;
    const states = classifyApartmentReadings(group.rows);
    return status === 'all' || Boolean(states[status]);
  });
  return { valid: true, groups: out };
}
