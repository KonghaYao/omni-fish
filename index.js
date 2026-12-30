// Compatibility entry: the running host cached the package-root index.js path
// before the TypeScript migration. Keep it as a thin ESM bridge to dist/.
export * from './dist/index.js';
