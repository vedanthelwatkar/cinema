#!/usr/bin/env node
'use strict';
// Static tenancy guard (the runtime guards are RLS + the integration suite). Fails when:
//  1. a migration creates a table with a TenantId column but never calls addTenantRls for it;
//  2. application code takes the tenant from the request body, query, params or headers;
//  3. application code builds SQL with ${...} interpolation inside a SQL-looking template literal;
//  4. RLS Bypass is set outside packages/db, or skipTenantCheck is used without a reason or outside platform-admin code.
// A reviewed exception needs a "tenancy-check: allow <reason>" comment on the same or previous line.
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
const allowed = (lines, n) =>
  /tenancy-check: allow \S/.test(lines[n - 1] || '') || /tenancy-check: allow \S/.test(lines[n - 2] || '');
const norm = (t) =>
  t
    .replace(/[[\]]/g, '')
    .replace(/^(?!\w+\.)/, 'dbo.')
    .toLowerCase();

// 1. Migrations: TenantId tables need RLS.
for (const file of walk(path.join(root, 'packages/db/migrations'))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const rls = new Set(
    [...text.matchAll(/addTenantRls\(\s*\w+\s*,\s*['"`]([^'"`]+)['"`]/g)].map((m) => norm(m[1])),
  );
  for (const m of text.matchAll(/CREATE TABLE\s+([\w.[\]]+)\s*\(([\s\S]*?)`/gi)) {
    if (!/^\s*\[?TenantId\]?\s+INT\b/im.test(m[2])) continue;
    const n = lineOf(text, m.index);
    if (!rls.has(norm(m[1])) && !allowed(lines, n))
      report(file, n, `table ${m[1]} has TenantId but no addTenantRls() in this migration`);
  }
}

// 2–4. Application code.
const appDirs = fs.existsSync(root)
  ? ['services', 'packages'].flatMap((d) =>
      fs.existsSync(path.join(root, d))
        ? fs.readdirSync(path.join(root, d)).map((s) => path.join(root, d, s, 'src'))
        : [],
    )
  : [];
for (const file of appDirs.flatMap((d) => walk(d))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const isDbPkg = file.includes(`${path.sep}packages${path.sep}db${path.sep}`);
  lines.forEach((l, i) => {
    const n = i + 1;
    if (allowed(lines, n)) return;
    if (/req\.(body|query|params|headers)\s*(\.|\[\s*['"`])\s*(x-)?tenant[-_]?id/i.test(l))
      report(
        file,
        n,
        'tenant taken from the request (must come from the authenticated principal or host mapping)',
      );
    if (!isDbPkg && /SESSION_CONTEXT\s*\(\s*N?'Bypass'/.test(l))
      report(file, n, 'RLS Bypass set outside packages/db (use withSystemContext with a reason)');
    if (!isDbPkg && /skipTenantCheck/.test(l)) {
      if (!/skipTenantCheck\s*:\s*['"`][\w:.-]{3,}['"`]/.test(l))
        report(file, n, 'skipTenantCheck must carry a reason string');
      else if (!/platform/i.test(path.basename(file)))
        report(file, n, 'skipTenantCheck is only allowed in platform-admin code');
    }
  });
  for (const m of text.matchAll(/`([^`]*)`/g)) {
    const body = m[1];
    if (
      !/\$\{/.test(body) ||
      !/\b(SELECT|INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|MERGE\s|EXEC\s)/i.test(body)
    )
      continue;
    // Interpolating a named constant fragment (UPPER_CASE) or a helper is still flagged unless allowed.
    const n = lineOf(text, m.index);
    if (!allowed(lines, n))
      report(
        file,
        n,
        'SQL built with ${...} interpolation (use replacements/bind, or allow-list with a reviewed comment)',
      );
  }
}

if (problems.length) {
  for (const p of problems) console.log(`::error::${p}`);
  console.log(`\n${problems.length} tenancy problem(s).`);
  process.exit(1);
}
console.log('Tenancy static checks OK');
