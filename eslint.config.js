import js from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

// `globals` is intentionally not a dependency. Keep the runtime globals this
// repository actually needs so lint stays offline and dependency-free.
const nodeGlobals = {
  Buffer: 'readonly',
  DOMException: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  Headers: 'readonly',
  MessageChannel: 'readonly',
  MessagePort: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  WebSocket: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  clearImmediate: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  exports: 'writable',
  fetch: 'readonly',
  global: 'readonly',
  globalThis: 'readonly',
  module: 'writable',
  navigator: 'readonly',
  performance: 'readonly',
  process: 'readonly',
  queueMicrotask: 'readonly',
  require: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
};

// src/client.ts runs as a browser script inside DSH's module loader and talks to
// DOM/WebAudio APIs directly.
const browserGlobals = {
  Audio: 'readonly',
  AudioContext: 'readonly',
  CanvasRenderingContext2D: 'readonly',
  DOMException: 'readonly',
  DOMRect: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  FormData: 'readonly',
  HTMLCanvasElement: 'readonly',
  HTMLElement: 'readonly',
  HTMLMediaElement: 'readonly',
  Headers: 'readonly',
  Image: 'readonly',
  IntersectionObserver: 'readonly',
  MediaRecorder: 'readonly',
  MediaStream: 'readonly',
  MessageChannel: 'readonly',
  MessagePort: 'readonly',
  MutationObserver: 'readonly',
  Node: 'readonly',
  Request: 'readonly',
  ResizeObserver: 'readonly',
  Response: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  WebGL2RenderingContext: 'readonly',
  WebGLRenderingContext: 'readonly',
  WebSocket: 'readonly',
  Worker: 'readonly',
  alert: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  cancelAnimationFrame: 'readonly',
  cancelIdleCallback: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  confirm: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  devicePixelRatio: 'readonly',
  document: 'readonly',
  fetch: 'readonly',
  getComputedStyle: 'readonly',
  globalThis: 'readonly',
  history: 'readonly',
  localStorage: 'readonly',
  location: 'readonly',
  matchMedia: 'readonly',
  navigator: 'readonly',
  performance: 'readonly',
  prompt: 'readonly',
  queueMicrotask: 'readonly',
  requestAnimationFrame: 'readonly',
  requestIdleCallback: 'readonly',
  screen: 'readonly',
  self: 'readonly',
  sessionStorage: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
  webkitAudioContext: 'readonly',
  window: 'readonly',
};

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      '.omni-voices/**',
      // Legacy compiled plugin artifacts; TypeScript sources under src/ are canonical.
      'client.js',
      'index.js',
      'lib/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // ESLint config and other plain JS files run on Node.
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: {
      globals: nodeGlobals,
    },
  },
  {
    // Host half, tests, and configs run on Node.
    files: ['src/index.ts', 'src/lib/**/*.ts', 'test/**/*.ts', 'vitest.config.ts'],
    languageOptions: {
      globals: nodeGlobals,
    },
  },
  {
    // The client half is a DOM script; it has no import/export statements.
    files: ['src/client.ts', 'src/globals.d.ts'],
    languageOptions: {
      globals: {
        ...browserGlobals,
        // Provided by DSH's module loader around the factory.
        require: 'readonly',
      },
      sourceType: 'script',
    },
  },
  {
    files: ['**/*.ts'],
    rules: {
      // TypeScript itself resolves identifiers; core no-undef produces false
      // positives for ambient declarations (e.g. `require` in globals.d.ts).
      'no-undef': 'off',
      // The JS->TS migration keeps explicit `any` at DSH/browser boundaries;
      // implicit any is still disabled by tsconfig.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  prettierConfig,
);
