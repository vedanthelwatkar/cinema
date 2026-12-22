'use strict';
// Published API docs (docs/api-conventions.md → OpenAPI): GET <base>/docs renders the committed
// openapi/<service>.json as one static HTML page, GET <base>/docs/openapi.json serves the file.
// Plain HTML on purpose: no scripts, no third-party assets, works offline on the client's server
// and under a CSP that allows nothing but the inline style. Every value is escaped.
const fs = require('node:fs');
const path = require('node:path');
const { exampleOf, deref } = require('./apiExamples');

const SPEC_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'openapi');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const HOST = 'https://api.example.com';
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ENTITIES[c]);
const pre = (text) => `<pre><code>${esc(text)}</code></pre>`;
const slug = (v) => String(v).replace(/[^A-Za-z0-9_-]+/g, '-');

function typeOf(s, spec) {
  if (s.type === 'array') return `array of ${typeOf(deref(s.items, spec), spec)}`;
  return [s.type || (s.properties ? 'object' : 'any'), s.format && `(${s.format})`].filter(Boolean).join(' ');
}

function rulesOf(s) {
  const out = [];
  if (s.enum) out.push(`one of ${s.enum.filter((v) => v !== null).join(', ')}`);
  if (s.minimum !== undefined) out.push(`${s.exclusiveMinimum === true ? '>' : '≥'} ${s.minimum}`);
  if (s.maximum !== undefined) out.push(`${s.exclusiveMaximum === true ? '<' : '≤'} ${s.maximum}`);
  if (s.minLength) out.push(`min length ${s.minLength}`);
  if (s.maxLength !== undefined) out.push(`max length ${s.maxLength}`);
  if (s.minItems) out.push(`min items ${s.minItems}`);
  if (s.maxItems !== undefined) out.push(`max items ${s.maxItems}`);
  if (s.uniqueItems) out.push('unique items');
  if (s.nullable) out.push('may be null');
  if (s.default !== undefined) out.push(`default ${JSON.stringify(s.default)}`);
  if (s.pattern) out.push(`pattern ${s.pattern}`);
  if (s.description) out.push(s.description);
  return out.join('; ');
}

/** Nested properties as flat rows: items[].screenId. */
function fieldRows(schema, spec, prefix = '', depth = 0) {
  const s = deref(schema, spec);
  if (depth > 6) return [];
  if (s.type === 'array') return fieldRows(s.items, spec, `${prefix}[]`, depth + 1);
  const required = new Set(s.required || []);
  return Object.entries(s.properties || {}).flatMap(([key, prop]) => {
    const p = deref(prop, spec);
    const name = prefix ? `${prefix}.${key}` : key;
    return [
      { name, type: typeOf(p, spec), required: required.has(key), rules: rulesOf(p) },
      ...fieldRows(p, spec, name, depth + 1),
    ];
  });
}

function table(title, rows) {
  if (!rows.length) return '';
  const body = rows
    .map(
      (r) =>
        `<tr><td><code>${esc(r.name)}</code></td><td>${esc(r.type)}</td><td>${r.required ? 'yes' : 'no'}</td><td>${esc(r.rules)}</td></tr>`,
    )
    .join('');
  return `<h4>${esc(title)}</h4><table><thead><tr><th>Name</th><th>Type</th><th>Required</th><th>Rules</th></tr></thead><tbody>${body}</tbody></table>`;
}

const jsonBody = (content = {}) => content['application/json'];

function curlFor(method, p, op, params, spec) {
  const quote = (v) => `'${String(v).replaceAll("'", "'\\''")}'`;
  const value = (x) => exampleOf(x.schema, spec, x.name);
  const url = params
    .filter((x) => x.in === 'path')
    .reduce((u, x) => u.replace(`{${x.name}}`, encodeURIComponent(value(x))), p);
  const query = params
    .filter((x) => x.in === 'query' && x.required)
    .map((x) => `${encodeURIComponent(x.name)}=${encodeURIComponent(value(x))}`)
    .join('&');
  const lines = [`curl -X ${method.toUpperCase()} ${quote(`${HOST}${url}${query ? `?${query}` : ''}`)}`];
  if ((op.security || spec.security || []).length) lines.push(`-H 'Authorization: Bearer <access token>'`);
  for (const x of params.filter((h) => h.in === 'header' && h.required))
    lines.push(`-H ${quote(`${x.name}: ${value(x)}`)}`);
  const content = (op.requestBody && op.requestBody.content) || {};
  if (content['multipart/form-data']) lines.push(`-F 'file=@sample-file'`);
  else if (jsonBody(content)) {
    lines.push(`-H 'Content-Type: application/json'`);
    lines.push(`-d ${quote(JSON.stringify(exampleOf(jsonBody(content).schema, spec), null, 2))}`);
  }
  return lines.join(' \\\n  ');
}

function operationHtml(method, p, op, spec) {
  const params = (op.parameters || []).map((x) => deref(x, spec));
  const body = jsonBody(op.requestBody && op.requestBody.content);
  const responses = Object.entries(op.responses || {}).map(([status, r]) => [status, deref(r, spec)]);
  const ok = responses.find(([status]) => status.startsWith('2'));
  const okBody = ok && jsonBody(ok[1].content);
  return [
    `<details id="${esc(slug(op.operationId || `${method}-${p}`))}">`,
    `<summary><b class="${method}">${method.toUpperCase()}</b> <code>${esc(p)}</code> <span>${esc(op.summary || '')}</span></summary>`,
    op.description ? `<p>${esc(op.description)}</p>` : '',
    table(
      'Parameters',
      params.map((x) => ({
        name: x.name,
        type: `${typeOf(deref(x.schema, spec), spec)}, in ${x.in}`,
        required: Boolean(x.required),
        rules: [x.description, rulesOf(deref(x.schema, spec))].filter(Boolean).join('; '),
      })),
    ),
    body ? table('Request body', fieldRows(body.schema, spec)) : '',
    '<h4>Example request</h4>',
    pre(curlFor(method, p, op, params, spec)),
    '<h4>Responses</h4><ul>',
    ...responses.map(([status, r]) => `<li><b>${esc(status)}</b> ${esc(r.description || '')}</li>`),
    '</ul>',
    okBody
      ? `<h4>Example response (${esc(ok[0])})</h4>${pre(JSON.stringify(exampleOf(okBody.schema, spec), null, 2))}`
      : '',
    '</details>',
  ].join('\n');
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;color:#1c2330;background:#fff;margin:0 auto;max-width:1100px;padding:24px 16px}
code,pre{font-family:ui-monospace,Consolas,monospace;font-size:13px}
pre{background:#f4f6f9;border:1px solid #dde2ea;border-radius:6px;padding:12px;overflow-x:auto}
table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}
td,th{border:1px solid #dde2ea;padding:4px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
details{border:1px solid #dde2ea;border-radius:6px;margin:8px 0;padding:8px 12px}
summary{cursor:pointer}summary span{color:#4a5568}
.get{color:#1559b0}.post{color:#1c7a3d}.put,.patch{color:#9a5b00}.delete{color:#b3261e}
nav a{margin-right:12px}`;

const ERROR_EXAMPLE = {
  error: {
    code: 'VALIDATION_ERROR',
    message: 'Request validation failed.',
    details: [{ path: 'body.name', message: '"name" is required', type: 'any.required' }],
    requestId: '11111111-2222-4333-8444-555555555555',
  },
};

/**
 * @param {object} spec parsed OpenAPI document
 * @param {{ specUrl: string, intro?: string }} opts intro: trusted HTML from our own source,
 *   shown first
 */
function renderApiDocs(spec, { specUrl, intro = '' }) {
  const byTag = new Map();
  for (const [p, ops] of Object.entries(spec.paths || {}))
    for (const method of METHODS.filter((m) => ops[m])) {
      const tag = (ops[method].tags || ['Other'])[0];
      byTag.set(tag, [...(byTag.get(tag) || []), operationHtml(method, p, ops[method], spec)]);
    }
  const tags = [...byTag.keys()].sort();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(spec.info.title)}</title><style>${STYLE}</style></head><body>
<h1>${esc(spec.info.title)}</h1>
<p>Version ${esc(spec.info.version)}. Machine-readable contract: <a href="${esc(specUrl)}">openapi.json</a> (OpenAPI ${esc(spec.openapi)}).</p>
${intro}
<h2>Conventions</h2>
<ul>
<li>Money is an integer number of paise. Times are UTC (ISO 8601); fields named as dates are calendar dates (YYYY-MM-DD).</li>
<li>Examples are generated from the contract: each field has a valid shape, but ids and codes are placeholders, so replace them with your own.</li>
<li>Every error has the same body. Switch on <code>error.code</code>, never on the message, and quote <code>requestId</code> when you report a problem.</li>
</ul>
${pre(JSON.stringify(ERROR_EXAMPLE, null, 2))}
<h2>Operations</h2>
<nav>${tags.map((t) => `<a href="#tag-${esc(slug(t))}">${esc(t)}</a>`).join('')}</nav>
${tags.map((t) => `<h3 id="tag-${esc(slug(t))}">${esc(t)}</h3>\n${byTag.get(t).join('\n')}`).join('\n')}
</body></html>
`;
}

/**
 * Mount the docs of `service` under `base` (its public path prefix). The page is the same for
 * everyone and holds no tenant data; it is rendered once, on the first request.
 */
function mountApiDocs(app, { service, base, intro }) {
  const file = path.join(SPEC_DIR, `${service}.json`);
  if (!fs.existsSync(file)) throw new Error(`api docs: ${file} is missing (npm run gen:spec)`);
  let page = null;
  const load = () => {
    if (!page) {
      const json = fs.readFileSync(file, 'utf8');
      page = { json, html: renderApiDocs(JSON.parse(json), { specUrl: `${base}/docs/openapi.json`, intro }) };
    }
    return page;
  };
  app.get(`${base}/docs`, (req, res) => {
    res.set('Content-Security-Policy', CSP).type('html').send(load().html);
  });
  app.get(`${base}/docs/openapi.json`, (req, res) => {
    res.type('json').send(load().json);
  });
}

module.exports = { mountApiDocs, renderApiDocs };
