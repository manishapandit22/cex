module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: { node: true, es2022: true },
  ignorePatterns: ['dist/', 'node_modules/', 'coverage/', '.next/', 'next-env.d.ts'],
  rules: {
    'no-restricted-syntax': [
      'error',
      { selector: "CallExpression[callee.name='parseFloat'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with parseFloat.' },
      { selector: "CallExpression[callee.name='Number'] > Identifier[name=/^(price|quantity|amount|balance)$/i]", message: 'Do not parse money with Number.' }
    ]
  },
  overrides: [
    {
      // Section 8.4: no float arithmetic on money in the web app. Amounts are strings and BigInt, converted only in lib/format.ts.
      files: ['apps/web/src/**/*.ts', 'apps/web/src/**/*.tsx'],
      excludedFiles: ['**/*.test.ts', '**/*.test.tsx'],
      env: { browser: true, node: false },
      rules: {
        'no-restricted-globals': ['error', { name: 'parseFloat', message: 'Do not parse money with parseFloat; use parseInputToScaled from lib/format.' }],
        'no-restricted-syntax': [
          'error',
          { selector: "CallExpression[callee.name='Number']", message: 'Do not use Number() in the web app; money is BigInt. Use lib/format.' },
          { selector: "CallExpression[callee.name='parseFloat']", message: 'Do not parse money with parseFloat; use parseInputToScaled from lib/format.' },
          { selector: "CallExpression[callee.name='parseInt']", message: 'Do not use parseInt on amounts; use parseInputToScaled from lib/format.' },
          { selector: "CallExpression[callee.object.name='Number'][callee.property.name=/^(parseFloat|parseInt)$/]", message: 'Do not parse money with Number.parseFloat/parseInt.' },
          { selector: "UnaryExpression[operator='+'][argument.type='Identifier']", message: 'Unary + converts to a float; do not use it on amounts.' },
        ],
      },
    },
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
