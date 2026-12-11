'use strict';
const js = require('@eslint/js');
const globals = require('globals');
const prettier = require('eslint-config-prettier');

// SQL must never be built from strings (docs/database.md → Querying rules #4): a template literal
// with expressions, string concatenation, or a tagged template passed to `.query(` fails lint.
const SQL_START = '/^\\s*(SELECT|INSERT|UPDATE|DELETE|MERGE|EXEC)\\s/i';
// Clause fragments appended to a query (` AND Title LIKE …`), upper case only so prose doesn't match.
const SQL_CLAUSE = '/^\\s*(FROM|WHERE|AND|OR|SET|VALUES|JOIN|ORDER BY|GROUP BY|HAVING)\\s/';
const noStringSql = [
  'error',
  {
    selector: "CallExpression[callee.property.name='query'] > TemplateLiteral[expressions.length>0]",
    message: 'No SQL built from template literals: use replacements/bind.',
  },
  {
    selector: "CallExpression[callee.property.name='query'] > BinaryExpression[operator='+']",
    message: 'No SQL built by string concatenation: use replacements/bind.',
  },
  {
    selector: "CallExpression[callee.property.name='query'] > TaggedTemplateExpression",
    message: 'No tagged-template SQL: use replacements/bind.',
  },
  {
    selector: "CallExpression[callee.name='query'] > TemplateLiteral[expressions.length>0]",
    message: 'No SQL built from template literals: use replacements/bind.',
  },
  {
    selector: "CallExpression[callee.name='query'] > BinaryExpression[operator='+']",
    message: 'No SQL built by string concatenation: use replacements/bind.',
  },
  {
    selector:
      "CallExpression:matches([callee.property.name='literal'], [callee.name='literal'])[arguments.0.type!='Literal']",
    message: 'Sequelize.literal() only with a constant string; values go through replacements/bind.',
  },
  // Paths that skip the tenant guard hooks (packages/db/src/tenantGuard.js).
  {
    selector: "Property:matches([key.name='hooks'], [key.value='hooks']):not([value.value=true])",
    message: '`hooks` other than true skips the tenant guard. Not allowed.',
  },
  {
    selector: 'CallExpression[callee.property.name=/^(increment|decrement|unscoped)$/]',
    message:
      'increment/decrement/unscoped bypass the tenant guard or the secret-column scope; use update/attributes.',
  },
  {
    selector:
      "CallExpression[callee.property.name='scope']:matches([arguments.length=0], [arguments.0.raw='null'], [arguments.0.raw='false'], [arguments.0.raw='0'], [arguments.0.raw=\"''\"], [arguments.0.raw='\"\"'], [arguments.0.type='Identifier'][arguments.0.name='undefined'], [arguments.0.type='ArrayExpression'][arguments.0.elements.length=0])",
    message:
      'scope() with no scope (none, null, false, 0, empty string or empty array) drops the default scope (secret columns) like unscoped(). Not allowed.',
  },
  {
    selector: "Property:matches([key.name='truncate'], [key.value='truncate']):not([value.value=false])",
    message: "`truncate` deletes every tenant's rows and skips the guard. Not allowed.",
  },
  {
    selector: "CallExpression[callee.property.name='truncate']",
    message: "Model.truncate() deletes every tenant's rows and skips the guard. Not allowed.",
  },
];

// SQL assembled before the call (A93): a SQL-looking template with expressions, or a SQL-looking
// string joined with + to a non-literal, anywhere in source and scripts (tests may build SQL from
// fixed table names). Static pieces joined together are fine. A direct argument of query() is left
// to the rules above, so a line is reported once.
const noSqlAnywhere = [
  {
    selector: `:not(CallExpression[callee.property.name='query'], CallExpression[callee.name='query'], TaggedTemplateExpression) > TemplateLiteral[expressions.length>0] > TemplateElement:first-child:matches([value.raw=${SQL_START}], [value.raw=${SQL_CLAUSE}])`,
    message: 'No SQL built from template literals: use replacements/bind.',
  },
  {
    selector: `:not(CallExpression[callee.property.name='query'], CallExpression[callee.name='query']) > BinaryExpression[operator='+'][left.type='Literal']:matches([left.value=${SQL_START}], [left.value=${SQL_CLAUSE}])[right.type!='Literal']`,
    message: 'No SQL built by string concatenation: use replacements/bind.',
  },
  {
    // sql += ' AND x = ' + v / sql += `…${v}`: appending a dynamic piece to a query string.
    selector: `AssignmentExpression[operator='+=']:matches([right.type='BinaryExpression'], [right.type='TemplateLiteral'][right.expressions.length>0], [right.type='Identifier'])[left.name=/sql|query|where/i]`,
    message: 'No SQL built by appending (+=) dynamic pieces: use replacements/bind.',
  },
];

module.exports = [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      // The apps are TypeScript 7 (native compiler, no JS API); typescript-eslint supports up to 6.0,
      // so they are gated by strict tsc instead until it supports 7 (D70).
      'apps/**',
      'openapi/**',
      'docs/**',
      '**/tests/fixtures/**',
      '.tools/**', // local tools, gh config and worktrees (git-excluded, never committed)
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-restricted-syntax': noStringSql,
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      eqeqeq: ['error', 'always'],
      'no-console': ['warn', { allow: ['error'] }],
    },
  },
  {
    // A32: a transaction owns one connection, which runs one query at a time. Promise.all over
    // queries gains nothing and races the rollback when one of them fails. Await in sequence.
    files: ['services/*/src/**/*.js', 'packages/*/src/**/*.js'],
    rules: {
      'no-restricted-syntax': [
        ...noStringSql,
        ...noSqlAnywhere,
        {
          selector: "CallExpression[callee.object.name='Promise'][callee.property.name='all']",
          message:
            'No Promise.all in service code: queries in a transaction share one connection; await them in sequence (A32).',
        },
      ],
    },
  },
  {
    files: [
      'scripts/**/*.js',
      'services/*/scripts/**/*.js',
      '.github/scripts/**/*.js',
      'packages/db/migrations/**/*.js',
    ],
    ignores: [
      // Merged before this rule existed and never edited again (migration rules); its identifiers
      // come from the migration's own constants.
      'packages/db/migrations/202612091010-movies-tax-hardening.js',
    ],
    rules: { 'no-restricted-syntax': [...noStringSql, ...noSqlAnywhere] },
  },
  {
    files: ['**/tests/**/*.js', '**/*.test.js', 'jest.*.js', '**/jest.config.js', 'scripts/jest/**/*.js'],
    languageOptions: { globals: { ...globals.jest } },
  },
  {
    // Command-line tools print their results.
    files: ['scripts/**/*.js', 'services/*/scripts/**/*.js', '.github/scripts/**/*.js'],
    rules: { 'no-console': 'off' },
  },
  prettier,
];
