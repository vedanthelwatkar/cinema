#!/usr/bin/env node
'use strict';
// Static tenancy guard (the runtime guards are RLS + the integration suite). Fails when:
//  1. a migration creates a table with a TenantId column (CREATE TABLE, queryInterface.createTable,
//     or ALTER TABLE … ADD TenantId) without RLS for it in the same migration: addTenantRls, or
//     createTenantTable, which creates the table and its RLS together;
//  2. application code takes the tenant from the request body, query, params or headers (property
//     access, optional chaining, destructuring, req.get / req.header);
//  3. application code builds SQL from strings: ${...} inside a SQL-looking template literal, or
//     + concatenation next to a SQL-looking string literal;
//  4. RLS Bypass is set outside packages/db; withSystemContext is used outside packages/db, the
//     jobs folders and platform-admin code; skipTenantCheck is used without a reason or outside
//     platform-admin code.
// A reviewed exception needs a "tenancy-check: allow <reason>" comment on the same or previous line.
// These are heuristics on top of code review, not a parser; comments and strings are told apart by
// a small lexer so a backtick in a comment can't hide the rest of a file.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] || process.cwd()); // absolute, so path checks below work for '.'
const problems = [];
const report = (file, line, msg) => problems.push(`${path.relative(root, file)}:${line}: ${msg}`);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'build', 'coverage'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(c|m)?js$|\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;
const ALLOW = /tenancy-check: allow \S/;
const allowed = (lines, n) => ALLOW.test(lines[n - 1] || '') || ALLOW.test(lines[n - 2] || '');
const norm = (t) =>
  t
    .replace(/[[\]"]/g, '')
    .replace(/^(?!\w+\.)/, 'dbo.')
    .toLowerCase();

/**
 * Splits source into string and template literals (comments dropped). Templates keep their raw
 * text, ${...} included; a template nested inside ${...} is its own token. Regex literals are not
 * recognised: a quote or backtick inside one may mis-split, which can only add false positives.
 */
function lex(text) {
  const tokens = []; // { kind: 'str' | 'tpl', start, end, value }
  const stack = []; // open templates: { start, depth } (depth = open braces inside the current ${})
  let i = 0;
  const n = text.length;
  const inExpr = () => stack.length && stack[stack.length - 1].depth > 0;
  const readTemplate = () => {
    // i is just past a backtick, or just past the } that closed a ${...}
    while (i < n) {
      const c = text[i];
      if (c === '\\') i += 2;
      else if (c === '`') {
        const t = stack.pop();
        i += 1;
        tokens.push({ kind: 'tpl', start: t.start, end: i, value: text.slice(t.start + 1, i - 1) });
        return;
      } else if (c === '$' && text[i + 1] === '{') {
        stack[stack.length - 1].depth = 1;
        i += 2;
        return;
      } else i += 1;
    }
  };
  while (i < n) {
    const c = text[i];
    if (stack.length && !inExpr()) {
      readTemplate();
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const e = text.indexOf('\n', i);
      i = e < 0 ? n : e;
    } else if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === "'" || c === '"') {
      const start = i;
      i += 1;
      while (i < n && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      tokens.push({ kind: 'str', start, end: i, value: text.slice(start + 1, i - 1) });
    } else if (c === '`') {
      stack.push({ start: i, depth: 0 });
      i += 1;
    } else if (inExpr() && c === '{') {
      stack[stack.length - 1].depth += 1;
      i += 1;
    } else if (inExpr() && c === '}') {
      stack[stack.length - 1].depth -= 1;
      i += 1;
    } else i += 1;
  }
  return tokens;
}

const SQL_START =
  /^\s*(SELECT\b|INSERT\s+(INTO\s+)?[\w[#@]|UPDATE\s+[\w[#@]|DELETE\s+(FROM\s+)?[\w[#@]|MERGE\s|EXEC(UTE)?\s|WITH\s+\w+\s+AS\s*\()/i;
const SQL_ANY =
  /\b(SELECT\s+[\w*[@]|INSERT\s+(INTO\s+)?[\w[#@]|UPDATE\s+[\w[\]#@.]+\s+SET\b|DELETE\s+(FROM\s+)?[\w[#@]|MERGE\s+(INTO\s+)?[\w[]|EXEC(UTE)?\s+[\w[@])/i;
const SQL_CLAUSE = /^\s*(FROM|WHERE|AND|OR|SET|VALUES|JOIN|ORDER\s+BY|GROUP\s+BY|ON)\b/i;

// 1. Migrations: TenantId tables need RLS.
const TENANT_COL = /(^|[,(]|\n)\s*\[?TenantId\]?\s+(INT|BIGINT)\b/i;
for (const file of walk(path.join(root, 'packages/db/migrations'))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const rls = new Set(
    [...text.matchAll(/(?:addTenantRls|createTenantTable)\(\s*\w+\s*,\s*['"`]([^'"`]+)['"`]/g)].map((m) =>
      norm(m[1]),
    ),
  );
  const need = (name, idx, how) => {
    const n = lineOf(text, idx);
    if (!rls.has(norm(name)) && !allowed(lines, n))
      report(
        file,
        n,
        `table ${name} gets TenantId (${how}) but no addTenantRls()/createTenantTable() in this migration`,
      );
  };
  for (const tok of lex(text)) {
    // Every CREATE TABLE statement in the literal, up to the next one.
    const parts = [
      ...tok.value.matchAll(/CREATE\s+TABLE\s+([\w.[\]"]+)\s*\(([\s\S]*?)(?=CREATE\s+TABLE|$)/gi),
    ];
    for (const m of parts) if (TENANT_COL.test(m[2])) need(m[1], tok.start + m.index, 'CREATE TABLE');
    for (const m of tok.value.matchAll(
      /ALTER\s+TABLE\s+([\w.[\]"]+)\s+ADD\s+(?:COLUMN\s+)?\[?TenantId\]?\s/gi,
    ))
      need(m[1], tok.start + m.index, 'ALTER TABLE ADD');
  }
  for (const m of text.matchAll(/\.createTable\(\s*['"`]([^'"`]+)['"`]\s*,\s*\{[\s\S]*?\bTenantId\s*:/g))
    need(m[1], m.index, 'queryInterface.createTable');
}

// 2–4. Application code.
const appDirs = fs.existsSync(root)
  ? ['services', 'packages'].flatMap((d) =>
      fs.existsSync(path.join(root, d))
        ? fs.readdirSync(path.join(root, d)).map((s) => path.join(root, d, s, 'src'))
        : [],
    )
  : [];
const REQ = String.raw`\breq(?:\?\.|\.)`;
const REQ_PART = String.raw`(?:body|query|params|headers)`;
const TENANT_KEY = String.raw`['"\`]?(?:x-)?tenant[-_]?id\b`;
const FROM_REQUEST = [
  new RegExp(`${REQ}${REQ_PART}\\s*(?:\\?\\.|\\.)?\\s*(?:\\[\\s*)?${TENANT_KEY}`, 'i'),
  new RegExp(`${REQ}(?:get|header)\\(\\s*${TENANT_KEY}`, 'i'),
];
const DESTRUCTURE = new RegExp(
  String.raw`\{[^{}]*\b(?:tenant[-_]?id|['"]x-tenant-id['"])\b[^{}]*\}\s*=\s*${REQ}${REQ_PART}\b`,
  'gi',
);
const sep = path.sep;
for (const file of appDirs.flatMap((d) => walk(d))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const rel = path.relative(root, file).split(sep).join('/');
  const isDbPkg = rel.startsWith('packages/db/');
  const isPlatform = /platform/i.test(path.basename(file));
  const isJob = /^services\/[^/]+\/src\/jobs\//.test(rel);
  lines.forEach((l, i) => {
    const n = i + 1;
    if (allowed(lines, n)) return;
    if (FROM_REQUEST.some((re) => re.test(l)))
      report(
        file,
        n,
        'tenant taken from the request (must come from the authenticated principal or host mapping)',
      );
    if (!isDbPkg && /SESSION_CONTEXT\s*\(\s*N?'Bypass'|sp_set_session_context[^;]*N?'Bypass'/i.test(l))
      report(file, n, 'RLS Bypass read or set outside packages/db (use withSystemContext with a reason)');
    if (!isDbPkg && !isJob && !isPlatform && /\bwithSystemContext\s*\(/.test(l))
      report(
        file,
        n,
        'withSystemContext outside packages/db, jobs and platform-admin code (needs a reviewed allow)',
      );
    if (!isDbPkg && /skipTenantCheck/.test(l)) {
      if (!/skipTenantCheck\s*:\s*['"`][\w:.-]{3,}['"`]/.test(l))
        report(file, n, 'skipTenantCheck must carry a reason string');
      else if (!isPlatform) report(file, n, 'skipTenantCheck is only allowed in platform-admin code');
    }
  });
  for (const m of text.matchAll(DESTRUCTURE)) {
    const n = lineOf(text, m.index);
    if (!allowed(lines, n)) report(file, n, 'tenant destructured from the request');
  }
  const tokens = lex(text);
  for (const tok of tokens) {
    const n = lineOf(text, tok.start);
    if (allowed(lines, n)) continue;
    if (tok.kind === 'tpl' && /\$\{/.test(tok.value) && SQL_ANY.test(tok.value)) {
      // Interpolating a named constant fragment (UPPER_CASE) or a helper is still flagged unless allowed.
      report(
        file,
        n,
        'SQL built with ${...} interpolation (use replacements/bind, or allow-list with a reviewed comment)',
      );
      continue;
    }
    // A SQL-looking string joined with + to something that is not itself a string literal.
    const before = text.slice(Math.max(0, tok.start - 40), tok.start);
    const after = text.slice(tok.end, tok.end + 40);
    const joined = /[^'"`\s]\s*\+\s*$/.test(before) || /^\s*\+\s*[^'"`\s]/.test(after);
    if (joined && (SQL_START.test(tok.value) || SQL_ANY.test(tok.value) || SQL_CLAUSE.test(tok.value)))
      report(
        file,
        n,
        'SQL built with + concatenation (use replacements/bind, or allow-list with a reviewed comment)',
      );
  }
}

if (problems.length) {
  for (const p of problems) console.log(`::error::${p}`);
  console.log(`\n${problems.length} tenancy problem(s).`);
  process.exit(1);
}
console.log('Tenancy static checks OK');
