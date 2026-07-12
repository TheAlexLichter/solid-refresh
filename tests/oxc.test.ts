import * as babel from '@babel/core';
import { describe, expect, it } from 'vitest';
import babelPlugin from '../src/babel';
import { transformSolidRefresh } from '../src/oxc';

describe('OXC transform', () => {
  it('registers components and contexts like the Babel transform', async () => {
    const source = `
      import { createContext } from 'solid-js';
      export const CounterContext = createContext(0);
      export function Counter() { return <button>Count</button>; }
    `;
    const native = transformSolidRefresh(source, '/src/App.tsx').code;
    const reference = (
      await babel.transformAsync(source, {
        filename: '/src/App.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [[babelPlugin, { bundler: 'vite' }]],
      })
    )?.code;

    for (const code of [native, reference]) {
      expect(code).toContain('CounterContext');
      expect(code).toContain('Counter');
      expect(code).toContain('$$context');
      expect(code).toContain('$$component');
      expect(code).toContain('import.meta.hot.accept');
    }
  });

  it('supports skip and reload pragmas', () => {
    const skipped = transformSolidRefresh(
      '/* @refresh skip */ export const App = () => null;',
      '/src/Skipped.tsx',
    ).code;
    const reloaded = transformSolidRefresh(
      '/* @refresh reload */ export const App = () => null;',
      '/src/Reloaded.tsx',
    ).code;

    expect(skipped).not.toContain('import.meta.hot.accept');
    expect(reloaded).toContain('$$decline');
    expect(reloaded).toContain('import.meta.hot.accept');
  });

  it('only reads refresh directives from comments', () => {
    const result = transformSolidRefresh(
      `
        const text = '@refresh skip';
        export function App() { return text; }
      `,
      '/src/Strings.tsx',
    ).code;

    expect(result).toContain('$$component');
    expect(result).toContain('import.meta.hot.accept');
  });

  it('excludes nested callback parameters from granular dependencies', () => {
    const result = transformSolidRefresh(
      `
        /* @refresh granular */
        const items = [1, 2];
        const external = 1;
        export function App() {
          return items.map(value => value + external);
        }
      `,
      '/src/Granular.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toContain('items');
    expect(dependencies).toContain('external');
    expect(dependencies).not.toMatch(/\bvalue\b/);
  });
});
