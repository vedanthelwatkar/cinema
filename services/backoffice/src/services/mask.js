'use strict';
// Personal details shortened for staff who may read a master but not edit it (N9).

/** 'AAPFU0939F' → '••••••939F'; anything too short to shorten is hidden whole. */
function maskTail(value, keep = 4) {
  if (!value) return null;
  const s = String(value);
  return s.length <= keep ? '•'.repeat(s.length) : '•'.repeat(s.length - keep) + s.slice(-keep);
}

/** 'accounts@example.com' → 'a•••@example.com' */
function maskEmail(value) {
  if (!value) return null;
  const [name, domain] = String(value).split('@');
  return domain ? `${name.slice(0, 1)}•••@${domain}` : maskTail(value);
}

module.exports = { maskTail, maskEmail };
