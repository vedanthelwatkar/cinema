'use strict';
// Seat layout validation (docs/backoffice.md → Screens & seat layout), pure: no DB. Shape and
// ranges are Joi's job (validators/screens.validators.js); this checks the seats against each
// other and the grid. Errors are 400 details on the offending seat (`body.seats.<i>.<field>`),
// so the designer can mark that seat. At most MAX_DETAILS are returned.
const { SEAT_TYPES } = require('@cbp/common/constants');

const MAX_DETAILS = 100;

/**
 * @param {{ rows: number, cols: number }} grid
 * @param {Array<{ row: string, number: number, label: string, x: number, y: number, type: string, coupleGroup: number|null }>} seats
 * @returns {Array<{ path: string, message: string, type: string }>}
 */
function layoutProblems(grid, seats) {
  const out = [];
  const add = (i, field, message, type) => {
    if (out.length < MAX_DETAILS) out.push({ path: `body.seats.${i}.${field}`, message, type });
  };
  const labels = new Map();
  const cells = new Map();
  const numbers = new Map();
  const rowAtY = new Map();
  const yOfRow = new Map();
  const groups = new Map();

  seats.forEach((s, i) => {
    if (s.x >= grid.cols) add(i, 'x', `must be less than the grid width (${grid.cols})`, 'seat.outOfGrid');
    if (s.y >= grid.rows) add(i, 'y', `must be less than the grid height (${grid.rows})`, 'seat.outOfGrid');

    // The ticket shows the label: it must say where the seat is.
    if (s.label !== `${s.row}${s.number}`)
      add(i, 'label', `must be ${s.row}${s.number} (row + number)`, 'seat.label');
    if (labels.has(s.label)) add(i, 'label', `duplicates seat ${labels.get(s.label)}`, 'seat.duplicate');
    else labels.set(s.label, i);

    const cell = `${s.x},${s.y}`;
    if (cells.has(cell))
      add(i, 'x', `overlaps seat ${seats[cells.get(cell)].label} at (${cell})`, 'seat.overlap');
    else cells.set(cell, i);

    const rn = `${s.row}|${s.number}`;
    if (numbers.has(rn))
      add(i, 'number', `row ${s.row} already has seat number ${s.number}`, 'seat.duplicate');
    else numbers.set(rn, i);

    // One row label per grid row and one grid row per label: what the customer reads as row "E"
    // is one physical line.
    if (rowAtY.has(s.y) && rowAtY.get(s.y) !== s.row)
      add(i, 'row', `grid row ${s.y} is already row ${rowAtY.get(s.y)}`, 'seat.rowMismatch');
    else rowAtY.set(s.y, s.row);
    if (yOfRow.has(s.row) && yOfRow.get(s.row) !== s.y)
      add(i, 'row', `row ${s.row} is already on grid row ${yOfRow.get(s.row)}`, 'seat.rowMismatch');
    else yOfRow.set(s.row, s.y);

    const couple = s.type === SEAT_TYPES.COUPLE;
    if (couple && (s.coupleGroup === null || s.coupleGroup === undefined))
      add(i, 'coupleGroup', 'is required for a couple seat', 'any.required');
    else if (!couple && s.coupleGroup !== null && s.coupleGroup !== undefined)
      add(i, 'coupleGroup', 'is only for couple seats', 'seat.coupleGroup');
    else if (couple) {
      const g = groups.get(s.coupleGroup) || [];
      g.push(i);
      groups.set(s.coupleGroup, g);
    }
  });

  // Couple seats come in exact pairs, side by side in the same row.
  for (const [group, members] of groups) {
    if (members.length !== 2) {
      for (const i of members)
        add(
          i,
          'coupleGroup',
          `couple ${group} must have exactly 2 seats (has ${members.length})`,
          'seat.couple',
        );
      continue;
    }
    const [a, b] = members.map((i) => seats[i]);
    if (a.y !== b.y || a.row !== b.row || Math.abs(a.x - b.x) !== 1)
      for (const i of members)
        add(i, 'coupleGroup', `couple ${group} seats must be adjacent in the same row`, 'seat.couple');
    else if (a.seatCategoryId !== b.seatCategoryId)
      for (const i of members)
        add(i, 'seatCategoryId', `couple ${group} seats must share one category`, 'seat.couple');
  }
  return out;
}

module.exports = { layoutProblems, MAX_DETAILS };
