#!/usr/bin/env node
'use strict';
// Static tenancy guard (the runtime guards are RLS + the integration suite). Fails when:
//  1. a migration gives a table a TenantId column (CREATE TABLE, ALTER TABLE … ADD, queryInterface
//     createTable / addColumn) without RLS for it in the same migration's up(): addTenantRls, or
//     createTenantTable, which creates the table and its RLS together;
//  2. application code takes the tenant from the request body, query, params, headers or cookies
//     (property access, optional chaining, destructuring, req.get / req.header);
//  3. application code builds SQL from strings: ${...} inside a SQL-looking template literal
//     (a statement, or a clause fragment such as ` AND Name LIKE '${q}'`), or + / += next to a
//     SQL-looking string literal;
//  4. RLS Bypass is read or set outside packages/db; withSystemContext is referenced outside
//     packages/db, platform-admin code in backoffice, operator scripts (services/*/scripts), or a
//     job (services/*/src/jobs) whose call carries a 'job:…' reason; skipTenantCheck is used without
//     a reason or outside platform-admin code.
// A reviewed exception needs a "// tenancy-check: allow <reason>" comment on the same or previous
// line. These are heuristics on top of code review, not a parser: a small lexer tells code,
// comments, strings, templates and regex literals apart, and a file it cannot split cleanly (an
// unclosed template or comment) is reported rather than skipped.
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
// Only in a line comment: the marker inside a string literal doesn't count.
const ALLOW = /\/\/.*\btenancy-check: allow \S/;
const allowed = (lines, n) => ALLOW.test(lines[n - 1] || '') || ALLOW.test(lines[n - 2] || '');
const norm = (t) =>
  t
    .replace(/[[\]"]/g, '')
    .replace(/^(?!\w+\.)/, 'dbo.')
    .toLowerCase();

// After one of these (or at the start), a / starts a regex literal, not a division.
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'case',
  'in',
  'of',
  'delete',
  'void',
  'throw',
  'new',
  'else',
  'do',
  'yield',
  'await',
]);

/**
 * Splits source into string and template literals. `code` is the source with comments blanked;
 * `bare` also blanks the contents of literals (quotes and newlines kept, so line numbers match). Templates keep their raw text, ${...} included; a template nested
 * inside ${...} is its own token. Regex literals are skipped. `unclosed` is set when a template,
 * comment or regex never closes: the split can't be trusted then.
 */
function lex(text) {
  const tokens = []; // { kind: 'str' | 'tpl', start, end, value }
  const stack = []; // open templates: { start, depth } (depth = open braces inside the current ${})
  const code = text.split('');
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (code[k] !== '\n') code[k] = ' ';
  };
  let i = 0;
  let prev = ''; // last significant code character
  let unclosed = false;
  const n = text.length;
  const inExpr = () => stack.length && stack[stack.length - 1].depth > 0;
  const prevWord = () => {
    const m = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, i - 20), i));
    return m ? m[1] : '';
  };
  const readTemplate = () => {
    // i is just past a backtick, or just past the } that closed a ${...}
    while (i < n) {
      const c = text[i];
      if (c === '\\') i += 2;
      else if (c === '`') {
        const t = stack.pop();
        i += 1;
        tokens.push({ kind: 'tpl', start: t.start, end: i, value: text.slice(t.start + 1, i - 1) });
        prev = '`';
        return;
      } else if (c === '$' && text[i + 1] === '{') {
        stack[stack.length - 1].depth = 1;
        i += 2;
        prev = '{';
        return;
      } else i += 1;
    }
    unclosed = true;
  };
  while (i < n) {
    const c = text[i];
    if (stack.length && !inExpr()) {
      readTemplate();
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const e = text.indexOf('\n', i);
      const end = e < 0 ? n : e;
      blank(i, end);
      i = end;
    } else if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      if (e < 0) unclosed = true;
      const end = e < 0 ? n : e + 2;
      blank(i, end);
      i = end;
    } else if (c === '/' && (prev === '' || REGEX_AFTER_CHAR.has(prev) || REGEX_AFTER_WORD.has(prevWord()))) {
      // Regex literal: to the closing / outside a [...] class.
      let k = i + 1;
      let inClass = false;
      while (k < n && text[k] !== '\n') {
        if (text[k] === '\\') k += 2;
        else if (inClass) k += text[k] === ']' ? ((inClass = false), 1) : 1;
        else if (text[k] === '[') {
          inClass = true;
          k += 1;
        } else if (text[k] === '/') break;
        else k += 1;
      }
      if (text[k] !== '/') unclosed = true;
      i = k + 1;
      while (i < n && /[a-z]/i.test(text[i])) i += 1; // flags
      prev = '/';
    } else if (c === "'" || c === '"') {
      const start = i;
      i += 1;
      while (i < n && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      tokens.push({ kind: 'str', start, end: i, value: text.slice(start + 1, i - 1) });
      prev = c;
    } else if (c === '`') {
      stack.push({ start: i, depth: 0 });
      i += 1;
    } else {
      if (inExpr() && c === '{') stack[stack.length - 1].depth += 1;
      else if (inExpr() && c === '}') stack[stack.length - 1].depth -= 1;
      if (!/\s/.test(c)) prev = c;
      i += 1;
    }
  }
  if (stack.length) unclosed = true;
  const withLiterals = code.join('');
  // `bare` also blanks literal contents (quotes kept), so identifier checks see only code.
  for (const t of tokens) blank(t.start + 1, t.end - 1);
  return { tokens, code: withLiterals, bare: code.join(''), unclosed };
}

const SQL_START =
  /^\s*(SELECT\b|INSERT\s+(INTO\s+)?[\w[#@]|UPDATE\s+[\w[#@]|DELETE\s+(FROM\s+)?[\w[#@]|MERGE\s|EXEC(UTE)?\s|WITH\s+\w+\s+AS\s*\()/i;
const SQL_ANY =
  /\b(SELECT\s+[\w*[@]|INSERT\s+(INTO\s+)?[\w[#@]|UPDATE\s+[\w[\]#@.]+\s+SET\b|DELETE\s+(FROM\s+)?[\w[#@]|MERGE\s+(INTO\s+)?[\w[]|EXEC(UTE)?\s+[\w[@])/i;
// Clause fragments are matched in upper case only, so English text ("Set the …") doesn't match.
const SQL_CLAUSE = /^\s*(FROM|WHERE|AND|OR|SET|VALUES|JOIN|ORDER\s+BY|GROUP\s+BY|ON|HAVING)\s/;
const SQL_VALUE = /\b(LIKE|IN)\s*\(?\s*N?'?%?\$\{|\b(WHERE|AND|OR)\s+[\w.[\]]+\s*(=|<>|<|>)\s*N?'?\$\{/;
const isSqlTemplate = (v) => /\$\{/.test(v) && (SQL_ANY.test(v) || SQL_CLAUSE.test(v) || SQL_VALUE.test(v));

// 1. Migrations: TenantId tables need RLS (calls in up() only; comments don't count).
const TENANT_COL = /(^|[,(]|\n)\s*\[?TenantId\]?\s+\[?(INT|BIGINT)\b/i;
for (const file of walk(path.join(root, 'packages/db/migrations'))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const { tokens, code, unclosed } = lex(text);
  if (unclosed)
    report(file, 1, 'could not split this file (unclosed template, comment or regex): check it by hand');
  const downAt = code.search(/\b(async\s+)?down\s*\(/);
  const upCode = downAt < 0 ? code : code.slice(0, downAt);
  const rls = new Set(
    [...upCode.matchAll(/(?:addTenantRls|createTenantTable)\(\s*\w+\s*,\s*['"`]([^'"`]+)['"`]/g)].map((m) =>
      norm(m[1]),
    ),
  );
  const need = (name, idx, how) => {
    const n = lineOf(text, idx);
    if (allowed(lines, n)) return;
    if (name === null)
      report(file, n, `TenantId added (${how}) to a table named by a variable: can't check RLS`);
    else if (!rls.has(norm(name)))
      report(
        file,
        n,
        `table ${name} gets TenantId (${how}) but no addTenantRls()/createTenantTable() in up()`,
      );
  };
  for (const tok of tokens) {
    // Every CREATE TABLE statement in the literal, up to the next one.
    for (const m of tok.value.matchAll(/CREATE\s+TABLE\s+([\w.[\]"]+)\s*\(([\s\S]*?)(?=CREATE\s+TABLE|$)/gi))
      if (TENANT_COL.test(m[2])) need(m[1], tok.start + m.index, 'CREATE TABLE');
    // ALTER TABLE … ADD a, b, TenantId INT (one statement, up to ; or the next ALTER).
    for (const m of tok.value.matchAll(
      /ALTER\s+TABLE\s+([\w.[\]"]+)\s+ADD\b([\s\S]*?)(?=;|ALTER\s+TABLE|$)/gi,
    ))
      if (/(^|,)\s*(COLUMN\s+)?\[?TenantId\]?\s+\[?(INT|BIGINT)\b/i.test(m[2]))
        need(m[1], tok.start + m.index, 'ALTER TABLE ADD');
  }
  for (const m of code.matchAll(/\.createTable\(\s*([^,]+?)\s*,\s*\{[\s\S]*?\bTenantId\s*:/g)) {
    const lit = /^['"`]([^'"`]+)['"`]$/.exec(m[1]);
    need(lit ? lit[1] : null, m.index, 'queryInterface.createTable');
  }
  for (const m of code.matchAll(/\.addColumn\(\s*([^,]+?)\s*,\s*['"`]TenantId['"`]/g)) {
    const lit = /^['"`]([^'"`]+)['"`]$/.exec(m[1]);
    need(lit ? lit[1] : null, m.index, 'queryInterface.addColumn');
  }
}

// 2–4. Application code (src) and operator scripts.
const dirsUnder = (d, sub) =>
  fs.existsSync(path.join(root, d))
    ? fs.readdirSync(path.join(root, d)).map((s) => path.join(root, d, s, sub))
    : [];
const appDirs = [
  ...dirsUnder('services', 'src'),
  ...dirsUnder('packages', 'src'),
  ...dirsUnder('services', 'scripts'),
];
const REQ = String.raw`\b(?:req|request)(?:\?\.|\.)`;
const REQ_PART = String.raw`(?:body|query|params|headers|cookies|signedCookies)`;
const TENANT_KEY = String.raw`['"\`]?(?:x-)?tenant(?:[-_]?(?:id|code|key))?\b`;
const FROM_REQUEST = [
  new RegExp(`${REQ}${REQ_PART}\\s*(?:\\?\\.|\\.)?\\s*(?:\\[\\s*)?${TENANT_KEY}`, 'i'),
  new RegExp(`${REQ}(?:get|header)\\(\\s*${TENANT_KEY}`, 'i'),
];
// { …tenantId… } = req.body, with one level of nesting ({ filter: { tenantId } }): the whole
// pattern is matched first, then searched for a tenant key.
const DESTRUCTURE = new RegExp(String.raw`\{(?:[^{}]|\{[^{}]*\})*\}\s*=\s*${REQ}${REQ_PART}\b`, 'gi');
const TENANT_IN_PATTERN = /\b(?:tenant(?:[-_]?(?:id|code|key))?)\b|['"]x-tenant(?:-id)?['"]/i;
for (const file of appDirs.flatMap((d) => walk(d))) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const rel = path.relative(root, file).split(path.sep).join('/');
  const isDbPkg = rel.startsWith('packages/db/');
  const isPlatform = /^services\/backoffice\/src\/(.+\/)?[^/]*platform[^/]*$/i.test(rel);
  const isScript = /^services\/[^/]+\/scripts\//.test(rel);
  const isJob = /^services\/[^/]+\/src\/jobs\//.test(rel);
  const { tokens, code, bare, unclosed } = lex(text);
  if (unclosed)
    report(file, 1, 'could not split this file (unclosed template, comment or regex): check it by hand');
  const codeLines = bare.split('\n');
  codeLines.forEach((l, i) => {
    const n = i + 1;
    if (allowed(lines, n)) return;
    // The request patterns read the real line: string keys (req.headers['x-tenant-id']) are blanked in code.
    if (FROM_REQUEST.some((re) => re.test(lines[i] || '')))
      report(
        file,
        n,
        'tenant taken from the request (must come from the authenticated principal or host mapping)',
      );
    if (
      !isDbPkg &&
      /SESSION_CONTEXT\s*\(\s*N?'Bypass'|sp_set_session_context[^;]*N?'Bypass'/i.test(lines[i] || '')
    )
      report(file, n, 'RLS Bypass read or set outside packages/db (use withSystemContext with a reason)');
    if (!isDbPkg && !isPlatform && !isScript && /\bwithSystemContext\b/.test(l)) {
      const jobCall = isJob && (/\bwithSystemContext\(\s*['"`]job:/.test(lines[i]) || /require\(/.test(l));
      if (!jobCall)
        report(
          file,
          n,
          isJob
            ? "withSystemContext in a job needs a 'job:…' reason"
            : 'withSystemContext outside packages/db, jobs and platform-admin code (needs a reviewed allow)',
        );
    }
    if (!isDbPkg && /skipTenantCheck/.test(l)) {
      if (!/skipTenantCheck\s*:\s*['"`][\w:.-]{3,}['"`]/.test(lines[i]))
        report(file, n, 'skipTenantCheck must carry a reason string');
      else if (!isPlatform) report(file, n, 'skipTenantCheck is only allowed in platform-admin code');
    }
  });
  for (const m of code.matchAll(DESTRUCTURE)) {
    if (!TENANT_IN_PATTERN.test(m[0])) continue;
    const n = lineOf(text, m.index);
    if (!allowed(lines, n)) report(file, n, 'tenant destructured from the request');
  }
  for (const tok of tokens) {
    const n = lineOf(text, tok.start);
    if (allowed(lines, n)) continue;
    if (tok.kind === 'tpl' && isSqlTemplate(tok.value)) {
      // Interpolating a named constant fragment (UPPER_CASE) or a helper is still flagged unless allowed.
      report(
        file,
        n,
        'SQL built with ${...} interpolation (use replacements/bind, or allow-list with a reviewed comment)',
      );
      continue;
    }
    // A SQL-looking string joined with + (or appended with +=) to something that is not a literal.
    const before = code.slice(Math.max(0, tok.start - 40), tok.start);
    const after = code.slice(tok.end, tok.end + 40);
    const joined = /(\+=|[^'"`\s]\s*\+)\s*$/.test(before) || /^\s*\+\s*[^'"`\s]/.test(after);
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
