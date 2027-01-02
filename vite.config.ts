import { defineConfig } from 'vite-plus'

import inventory from './scripts/real-test-inventory.json' with { type: 'json' }

const allTests = ['packages/*/tests/**/*.test.ts', 'packages/*/src/**/*.test.ts']
const realTests = inventory.map((row) => row.path)

/** Oxfmt style, shared with the generated-artifact formatter in packages/core/scripts. */
export const fmtOptions = {
  semi: false,
  singleQuote: true,
  trailingComma: 'all',
  printWidth: 100,
  tabWidth: 2,
  arrowParens: 'always',
  bracketSpacing: true,
  sortPackageJson: false,
} as const

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    passWithNoTests: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: allTests,
          exclude: [...realTests, '**/node_modules/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'real-electron',
          include: realTests,
          fileParallelism: false,
          env: { STAGEWRIGHT_E2E: '1' },
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        '**/tests/**',
        // Executable doc/site generators (run as scripts, not exercised by the unit suite).
        'packages/core/src/manifest/gen-tool-reference.ts',
        'packages/core/src/snapshot/renderer-entry.ts',
        // Executable benchmark report drivers are validated through their commands and real
        // Electron runs; their process-level entrypoints are not unit-test targets.
        'packages/bench/src/run-manifest.ts',
        'packages/bench/src/run-profile-bench.ts',
      ],
      // Global floors, set a couple of points under the current numbers so an honest addition
      // does not trip them but a real regression does. Enforced by the `pnpm test:coverage` CI cell.
      thresholds: {
        statements: 85,
        branches: 77,
        functions: 84,
        lines: 87,
      },
    },
  },
  lint: {
    plugins: ['typescript'],
    ignorePatterns: [
      '**/dist/**',
      '**/node_modules/**',
      '**/*.tsbuildinfo',
      'coverage/**',
      '**/.vite/**',
      'examples/*/out/**',
    ],
    options: {
      typeAware: true,
    },
    rules: {
      'typescript/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'typescript/no-explicit-any': 'error',
      'typescript/no-non-null-assertion': 'error',
      'typescript/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-console': 'off',
    },
    overrides: [
      {
        files: ['**/*.test.ts'],
        rules: {
          // Unit tests evaluate in-repo renderer/main body strings via Function() and assert on vi.fn() methods.
          'typescript/no-implied-eval': 'off',
          'typescript/unbound-method': 'off',
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: [
      '**/dist/**',
      '**/node_modules/**',
      'coverage/**',
      '**/.vite/**',
      'examples/*/out/**',
    ],
    associations: [{ files: ['llms.txt'], language: 'markdown' }],
    ...fmtOptions,
  },
  run: {
    // Keep script caching off: TypeScript 7's native Go binary bypasses Vite Task's
    // automatic file-I/O tracer, which otherwise replays stale tsc builds and typechecks.
    cache: {
      scripts: false,
      tasks: true,
    },
  },
  staged: {
    '*': 'vp check --fix',
  },
})
