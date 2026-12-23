'use strict';
// Writes openapi/<service>.json from the @openapi annotations next to the routes.
const fs = require('node:fs');
const path = require('node:path');
const swaggerJsdoc = require('swagger-jsdoc');
const components = require('../packages/common/src/http/openapi');

const service = process.argv[2];
const root = path.resolve(__dirname, '..');
// A plain service folder name only (checked before it is used in a path).
if (!/^[a-z][a-z0-9-]*$/.test(service || '') || !fs.existsSync(path.join(root, 'services', service))) {
  console.error('usage: gen-spec.js <service>');
  process.exit(1);
}
const dir = path.join(root, 'services', service);

const spec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: { title: `${service} API`, version: '0.1.0' },
    components,
    security: [{ bearerAuth: [] }],
  },
  // Glob patterns, where \ is an escape: Windows paths need / or no route file is found.
  apis: [path.join(root, 'packages/common/src/http/buildApp.js'), path.join(dir, 'src/routes/**/*.js')].map(
    (p) => p.split(path.sep).join('/'),
  ),
});

// Routes whose OpenAPI is generated from config (e.g. backoffice master routers) export
// { paths, schemas } from src/openapi.js; merged here so the spec covers them too.
const generated = path.join(dir, 'src', 'openapi.js');
if (fs.existsSync(generated)) {
  const extra = require(generated)();
  for (const [p, ops] of Object.entries(extra.paths || {})) {
    if (spec.paths && spec.paths[p]) throw new Error(`gen-spec: ${p} is both annotated and generated`);
    spec.paths = { ...spec.paths, [p]: ops };
  }
  for (const [name, schema] of Object.entries(extra.schemas || {})) {
    if (spec.components.schemas[name]) throw new Error(`gen-spec: schema ${name} defined twice`);
    spec.components.schemas[name] = schema;
  }
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys(v[k])]),
    );
  }
  return v;
}

const out = path.join(root, 'openapi', `${service}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(sortKeys(spec), null, 2) + '\n');
console.log(`wrote ${path.relative(root, out)} (${Object.keys(spec.paths || {}).length} paths)`);
