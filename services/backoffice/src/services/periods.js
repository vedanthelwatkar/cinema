'use strict';

/**
 * 400 details for periods { fromDate, toDate|null } that overlap within the same `key` value
 * (an open-ended period runs forever). Dates are YYYY-MM-DD text, both ends inclusive.
 */
function overlapDetails(items, key, what) {
  const details = [];
  const groups = new Map();
  items.forEach((it, i) => {
    const list = groups.get(it[key]) || [];
    list.push([it, i]);
    groups.set(it[key], list);
  });
  for (const list of groups.values()) {
    list.sort(([a], [b]) => (a.fromDate < b.fromDate ? -1 : a.fromDate > b.fromDate ? 1 : 0));
    for (let k = 1; k < list.length; k++) {
      const [prev] = list[k - 1];
      const [cur, i] = list[k];
      if (prev.toDate === null || prev.toDate >= cur.fromDate)
        details.push({
          path: `body.items.${i}.fromDate`,
          message: `overlaps another period for the same ${what}`,
          type: 'period.overlap',
        });
    }
  }
  return details;
}

module.exports = { overlapDetails };
