import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.ts'],
      // The client bundle is a browser script loaded by the DSH module loader;
      // it is not exercised by the Node test suite, and declarations emit no code.
      exclude: ['src/client.ts', 'src/**/*.d.ts', 'test/**'],
    },
  },
});
