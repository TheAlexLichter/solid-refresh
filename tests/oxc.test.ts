import * as babel from '@babel/core';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import babelPlugin from '../src/babel';
import { transformSolidRefresh } from '../src/oxc';

describe('OXC transform', () => {
  const expectValid = (code: string, id = '/src/App.tsx') => {
    expect(
      parseSync(id, code, {
        lang: id.endsWith('.tsx') ? 'tsx' : 'js',
        sourceType: 'module',
      }).errors,
    ).toEqual([]);
  };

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

  it('avoids collisions in reload pragma helpers', () => {
    const result = transformSolidRefresh(
      '/* @refresh reload */ const _$decline = true;',
      '/src/Reloaded.tsx',
    ).code;

    expect(result).toContain('$$decline as _$decline2');
    expectValid(result, '/src/Reloaded.tsx');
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

  it('generates helper bindings that do not collide with module bindings', () => {
    const result = transformSolidRefresh(
      `
        const _$component = 1;
        const _$context = 2;
        const _$refresh = 3;
        const _$registry = 4;
        const _$REGISTRY = 5;
        export const App = () => _$component + _$REGISTRY;
      `,
      '/src/Bindings.tsx',
    ).code;

    expect(result).toContain('$$component as _$component2');
    expect(result).toContain('const _$REGISTRY2 = _$registry2()');
    expectValid(result, '/src/Bindings.tsx');
  });

  it('unwraps parenthesized and TypeScript component and context initializers', () => {
    const result = transformSolidRefresh(
      `
        import { createContext, type Component } from 'solid-js';
        export const App = (() => null) as Component;
        export const Other = (() => null) satisfies Component;
        export const Parenthesized = (() => null);
        export const Context = (createContext(0) as ReturnType<typeof createContext>);
      `,
      '/src/Wrapped.tsx',
    ).code;

    expect(result.match(/\$component\(/g)).toHaveLength(3);
    expect(result.match(/\$context\(/g)).toHaveLength(1);
    expectValid(result, '/src/Wrapped.tsx');
  });

  it('preserves function hoisting when imports follow statements', () => {
    const result = transformSolidRefresh(
      `App(); import { value } from './value'; export function App() { return value; }`,
      '/src/Hoisted.tsx',
    ).code;

    expect(result.indexOf('var App =')).toBeLessThan(result.indexOf('App();'));
    expectValid(result, '/src/Hoisted.tsx');
  });

  it('keeps loop bindings scoped to their loops in granular dependencies', () => {
    const result = transformSolidRefresh(
      `
        const values = [];
        const value = 1;
        export function App() {
          for (let value of values) console.log(value);
          return value;
        }
      `,
      '/src/Loop.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toContain('values');
    expect(dependencies).toMatch(/\bvalue\b/);
  });

  it('inserts generated code after a hashbang', () => {
    const result = transformSolidRefresh(
      '#!/usr/bin/env node\nexport function App() {}',
      '/src/cli.js',
    ).code;

    expect(result.startsWith('#!/usr/bin/env node\nimport')).toBe(true);
    expectValid(result, '/src/cli.js');
  });
});
