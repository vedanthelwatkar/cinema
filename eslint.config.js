'use strict';
const js = require('@eslint/js');
const globals = require('globals');
const prettier = require('eslint-config-prettier');

// SQL must never be built from strings (docs/database.md → Querying rules #4): a template literal
// with expressions, string concatenation, or a tagged template passed to `.query(` fails lint.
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
  // Paths that skip the tenant guard hooks (packages/db/src/tenantGuard.js).
  {
    selector: "Property[key.name='hooks'][value.value=false]",
    message: '`hooks: false` skips the tenant guard. Not allowed.',
  },
  {
    selector: 'CallExpression[callee.property.name=/^(increment|decrement|unscoped)$/]',
    message:
      'increment/decrement/unscoped bypass the tenant guard or the secret-column scope; use update/attributes.',
  },
];

module.exports = [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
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
        {
          selector: "CallExpression[callee.object.name='Promise'][callee.property.name='all']",
          message:
            'No Promise.all in service code: queries in a transaction share one connection; await them in sequence (A32).',
        },
      ],
    },
  },
  {
    files: ['**/tests/**/*.js', '**/*.test.js', 'jest.*.js', '**/jest.config.js', 'scripts/jest/**/*.js'],
    languageOptions: { globals: { ...globals.jest } },
  },
  {
    files: ['scripts/**/*.js', 'services/*/scripts/**/*.js'],
    rules: { 'no-console': 'off' },
  },
  prettier,
];
