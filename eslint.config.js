import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['node_modules/', 'site/', 'ui/', 'build/'] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node }
    },
    rules: {
      // `try { ... } catch {}` is used on purpose for best-effort cleanup and optional files.
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  }
]
