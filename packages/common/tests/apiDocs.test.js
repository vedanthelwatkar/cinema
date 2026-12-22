'use strict';
// Published API docs: every generated example fits its own schema in every service's spec, every
// operation is on the page, and text from the spec is escaped.
const { renderApiDocs, mountApiDocs } = require('../src/http/apiDocs');
const { exampleOf, deref } = require('../src/http/apiExamples');
const { loadEnv, parts } = require('../src/env');

const SERVICES = ['backoffice', 'booking', 'inventory', 'partner', 'reporting'];
const specOf = (s) => require(`../../../openapi/${s}.json`);
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const operations = (spec) =>
  Object.entries(spec.paths).flatMap(([p, ops]) =>
    METHODS.filter((m) => ops[m]).map((m) => [`${m} ${p}`, ops[m]]),
  );

/** Where `value` breaks `schema` (the keywords our specs use). */
function problems(value, schema, spec, at) {
  const s = deref(schema, spec);
  const bad = (why) => [`${at}: ${why} (${JSON.stringify(value)})`];
  if (value === null) return s.nullable || !s.type ? [] : bad('null');
  if (s.enum && !s.enum.includes(value)) return bad('enum');
  if (s.type === 'array') {
    if (!Array.isArray(value)) return bad('not an array');
    if (value.length < (s.minItems || 0) || value.length > (s.maxItems ?? Infinity)) return bad('items');
    return value.flatMap((v, i) => problems(v, s.items || {}, spec, `${at}[${i}]`));
  }
  if (s.type === 'object') {
    const missing = (s.required || []).filter((k) => !(k in value)).map((k) => `${at}.${k}: missing`);
    return [
      ...missing,
      ...Object.entries(s.properties || {}).flatMap(([k, p]) =>
        k in value ? problems(value[k], p, spec, `${at}.${k}`) : [],
      ),
    ];
  }
  if (s.type === 'integer' && !Number.isInteger(value)) return bad('integer');
  if (['integer', 'number'].includes(s.type)) {
    if (typeof value !== 'number') return bad('number');
    if (value < s.minimum || (s.exclusiveMinimum === true && value === s.minimum)) return bad('minimum');
    if (value > s.maximum || (s.exclusiveMaximum === true && value === s.maximum)) return bad('maximum');
  }
  if (s.type === 'boolean' && typeof value !== 'boolean') return bad('boolean');
  if (s.type === 'string') {
    if (typeof value !== 'string') return bad('string');
    if (value.length < (s.minLength || 0) || value.length > (s.maxLength ?? Infinity)) return bad('length');
    if (s.pattern && !new RegExp(s.pattern, 'u').test(value)) return bad(`pattern ${s.pattern}`);
  }
  return [];
}

test.each(SERVICES)('%s: every example fits its schema and every operation is on the page', (service) => {
  const spec = specOf(service);
  const html = renderApiDocs(spec, { specUrl: '/x/docs/openapi.json' });
  const wrong = [];
  for (const [name, op] of operations(spec)) {
    const schemas = [
      ...(op.parameters || []).map((x) => deref(x, spec)).map((x) => [x.name, x.schema, x.name]),
      ...Object.values(op.requestBody?.content || {}).map((c) => ['body', c.schema]),
      ...Object.entries(op.responses).flatMap(([st, r]) =>
        Object.values(deref(r, spec).content || {}).map((c) => [st, c.schema]),
      ),
    ];
    for (const [where, schema, field] of schemas)
      wrong.push(...problems(exampleOf(schema, spec, field), schema, spec, `${name} ${where}`));
    if (op.operationId && !html.includes(`id="${op.operationId}"`)) wrong.push(`${name}: not on the page`);
  }
  expect(wrong).toEqual([]);
  expect(html).not.toMatch(/<script/i);
});

const small = (op, extra = {}) => ({
  openapi: '3.0.3',
  info: { title: 'T <b>', version: '1' },
  security: [{ bearerAuth: [] }],
  paths: { '/things/{id}': { put: { summary: 'S', responses: { 200: { description: 'ok' } }, ...op } } },
  ...extra,
});

test('spec text is escaped; quotes in a shell example stay inside the argument', () => {
  const html = renderApiDocs(
    small({
      summary: '<img src=x onerror=alert(1)>',
      description: 'a & b',
      parameters: [
        { in: 'path', name: 'id', required: true, schema: { type: 'integer', minimum: 1 } },
        { in: 'query', name: 'day', required: true, schema: { type: 'string', format: 'date' } },
        { in: 'header', name: 'If-Match', required: true, schema: { type: 'string', example: '"v"' } },
      ],
      requestBody: {
        content: {
          'application/json': {
            schema: { type: 'object', properties: { n: { type: 'string', example: "it's" } } },
          },
        },
      },
    }),
    { specUrl: '/d' },
  );
  expect(html).not.toContain('<img');
  expect(html).toContain('<title>T &lt;b&gt;</title>');
  expect(html).toContain('/things/1?day=2027-01-15');
  expect(html).toContain('If-Match: &quot;v&quot;');
  expect(html).toContain('it&#39;\\&#39;&#39;s');
  expect(html).toContain('Authorization: Bearer');
});

test('uploads use a form field; a public operation shows no token', () => {
  const html = renderApiDocs(
    small({
      security: [],
      requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } },
    }),
    { specUrl: '/d' },
  );
  expect(html).toContain('file=@sample-file');
  expect(html).not.toContain('Authorization: Bearer');
});

test('examples: bounds, maps, self-references and a broken $ref', () => {
  const spec = {
    components: {
      schemas: { Node: { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' } } } },
    },
  };
  expect(exampleOf({ type: 'integer', minimum: 5, exclusiveMinimum: true }, spec)).toBe(6);
  expect(exampleOf({ type: 'integer', maximum: 0 }, spec)).toBe(0);
  expect(exampleOf({ type: 'integer' }, spec, 'totalPaise')).toBe(25000);
  expect(exampleOf({ type: 'object', additionalProperties: { type: 'boolean' } }, spec)).toEqual({
    key: true,
  });
  expect(exampleOf({ $ref: '#/components/schemas/Node' }, spec)).toHaveProperty('next.next');
  expect(() => exampleOf({ $ref: '#/components/schemas/Nope' }, spec)).toThrow(/unresolved/);
});

test('a service without a spec fails at boot; production is off unless switched on', () => {
  expect(() => mountApiDocs({ get: jest.fn() }, { service: 'nope', base: '/x' })).toThrow(/gen:spec/);
  const base = { PORT: '1', CORS_ALLOWED_ORIGINS: 'https://a.example' };
  const on = (extra) => loadEnv([parts.base], { ...base, ...extra }).API_DOCS_ENABLED;
  expect(on({ NODE_ENV: 'development' })).toBe(true);
  expect(on({ NODE_ENV: 'production' })).toBe(false);
  expect(on({ NODE_ENV: 'production', API_DOCS_ENABLED: 'true' })).toBe(true);
});
