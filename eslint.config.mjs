import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/.turbo/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/.svelte-kit/**',
      // Generated before each bar task from the pinned brand file (products/iterbar/bar/scripts/brand-mark.mjs).
      'products/iterbar/bar/src/brand-mark.ts',
      ...['.claude', '.codex', '.cursor', '.factory', '.gemini', '.entire', '.opencode', '.pi']
        .map((directory) => `**/${directory}/**`),
    ],
  },
  {
    files: ['**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}'],
    ignores: ['products/diffpanel/vscode/browser-tests/**'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['products/diffpanel/vscode/browser-tests/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.browser },
  },
]);
