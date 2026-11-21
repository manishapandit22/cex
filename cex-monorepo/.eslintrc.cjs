module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: { node: true, es2022: true },
  ignorePatterns: ['dist/', 'node_modules/', 'coverage/'],
  rules: {
    'no-restricted-syntax': [
      'error',
      { selector: "CallExpression[callee.name='parseFloat'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with parseFloat.' },
      { selector: "CallExpression[callee.name='Number'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with Number.' }
    ]
  },
  overrides: [
    {
      // The engine's process() must be pure: no clock, randomness, I/O or environment access.
      files: ['apps/engine/src/engine/**/*.ts'],
      excludedFiles: ['**/*.test.ts'],
      rules: {
        'no-restricted-globals': ['error', 'process', 'console', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'fetch', 'Buffer'],
        'no-restricted-properties': [
          'error',
          { object: 'Date', property: 'now', message: 'The engine must not read the clock; use ctx.now.' },
          { object: 'Math', property: 'random', message: 'The engine must be deterministic.' },
          { object: 'performance', property: 'now', message: 'The engine must not read the clock.' },
        ],
        'no-restricted-imports': ['error', { patterns: ['node:*', 'fs', 'fs/*', 'net', 'http', 'https', 'child_process', 'crypto', 'ioredis', '@cex/db', '@prisma/client'] }],
        'no-restricted-syntax': [
          'error',
          { selector: "NewExpression[callee.name='Date']", message: 'The engine must not read the clock.' },
          { selector: "CallExpression[callee.name='Date']", message: 'The engine must not read the clock.' },
          { selector: "CallExpression[callee.name='parseFloat'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with parseFloat.' },
          { selector: "CallExpression[callee.name='Number'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with Number.' }
        ]
      }
    }
  ]
};
