'use strict';
// Example values for the published API docs (apiDocs.js), built from the OpenAPI schemas so they
// can't drift from the contract. Each value satisfies its own field's schema (type, enum, pattern,
// length, bounds); rules across fields or against the database are not represented.

// Tried in order; the first one the field's pattern and length accept is used.
const BY_NAME = Object.freeze({
  code: 'GOLD',
  title: 'Sample Film',
  email: 'staff@example.com',
  phone: '+919876543210',
  alternatePhone: '+919876543210',
  mobile: '+919876543210',
  contactPhone: '+919876543210',
  supportPhone: '+919876543210',
  erpCode: 'ERP001',
  name: 'Sample name',
  fileName: 'document.pdf',
  note: 'Sample note',
  token: '0a'.repeat(32),
  row: 'A',
  label: 'A1',
  seatLabel: 'A1',
  closesAt: '23:30',
});
const SAMPLES = Object.freeze([
  'Sample text',
  'AAAAAAAAB9E=', // rowVersion
  '#1A2B3C',
  '27AAPFU0939F1ZV', // GSTIN
  'AAPFU0939F', // PAN
  'MUMA12345B', // TAN
  '10012345678901', // FSSAI
  '400001', // pincode
  '27',
  'HDFC',
  'IND',
  'IN',
  '+919876543210',
  '9876543210', // mobile number without a country code
  '+91',
  '2027-01-15',
  '2027-01-15T10:00:00Z',
  '09:00',
  'Asia/Kolkata',
  'en',
  'sample-code',
  'sample_name',
  'SAMPLE',
  'A1',
  '0a'.repeat(32),
]);
const BY_FORMAT = Object.freeze({
  date: '2027-01-15',
  'date-time': '2027-01-15T10:00:00.000Z',
  email: 'staff@example.com',
  uri: 'https://www.example.com/sample',
  uuid: '11111111-2222-4333-8444-555555555555',
  binary: '(file)',
});

/** Follow a local $ref ("#/components/…"). */
function deref(schema, spec) {
  let s = schema || {};
  for (let i = 0; s && s.$ref && i < 10; i += 1)
    s = s.$ref
      .slice(2)
      .split('/')
      .reduce((node, key) => (node ? node[key] : undefined), spec);
  if (!s) throw new Error(`api docs: unresolved $ref ${schema.$ref}`);
  if (!s.allOf) return s;
  const merged = { ...s, type: 'object', properties: { ...s.properties }, required: [...(s.required || [])] };
  delete merged.allOf;
  for (const part of s.allOf.map((x) => deref(x, spec))) {
    Object.assign(merged.properties, part.properties);
    merged.required.push(...(part.required || []));
  }
  return merged;
}

function stringExample(s, name) {
  const fits = (v) =>
    v.length >= (s.minLength || 0) &&
    v.length <= (s.maxLength ?? Infinity) &&
    (!s.pattern || new RegExp(s.pattern, 'u').test(v));
  const candidates = [BY_FORMAT[s.format], BY_NAME[name], ...SAMPLES, 'x'.repeat(s.minLength || 1)];
  return candidates.find((v) => v !== undefined && fits(v)) ?? 'string';
}

function numberExample(s, name) {
  const step = s.type === 'integer' ? 1 : 0.5;
  const low = s.minimum === undefined ? -Infinity : s.minimum + (s.exclusiveMinimum === true ? step : 0);
  const high = s.maximum === undefined ? Infinity : s.maximum - (s.exclusiveMaximum === true ? step : 0);
  return Math.min(Math.max(/Paise$/.test(name || '') ? 25000 : 1, low), high);
}

/** An example value for `schema` (a property called `name`). */
function exampleOf(schema, spec, name, depth = 0) {
  const s = deref(schema, spec);
  if (s.example !== undefined) return s.example;
  if (s.enum) return s.enum.find((v) => v !== null);
  if (s.default !== undefined && s.default !== null) return s.default;
  if (s.type === 'boolean') return true;
  if (s.type === 'integer' || s.type === 'number') return numberExample(s, name);
  if (s.type === 'string') return stringExample(s, name);
  if (depth > 8) return null;
  if (s.type === 'array') return s.maxItems === 0 ? [] : [exampleOf(s.items || {}, spec, name, depth + 1)];
  if (s.type === 'object' || s.properties) {
    const out = {};
    for (const [key, prop] of Object.entries(s.properties || {}))
      out[key] = exampleOf(prop, spec, key, depth + 1);
    if (!s.properties && s.additionalProperties && typeof s.additionalProperties === 'object')
      out.key = exampleOf(s.additionalProperties, spec, 'key', depth + 1);
    return out;
  }
  return null;
}

module.exports = { exampleOf, deref };
