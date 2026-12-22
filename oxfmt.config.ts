import { defineConfig } from 'oxfmt';
import config from '@coryrylan/tools/oxfmt';

export default defineConfig({
  ...config,
  ignorePatterns: [
    'node_modules',
    'projects/**/dist',
    'projects/**/.wireit',
    'projects/**/.coverage',
    '.wireit/',
    '.eslintcache/',
    'pnpm-lock.yaml',
    'mise.lock',
    '*.bun-build',
    'LICENSE',
    'projects/docs/src/**/*.md',
    'projects/tools/src/vale/styles/',
    '**/CHANGELOG.md'
  ]
});
