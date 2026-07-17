import { readFileSync } from 'node:fs';
import * as babel from '@babel/core';
import solid from 'babel-preset-solid';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import babelPlugin from '../src/babel';
import { transformSolidRefresh } from '../src/oxc';

describe('OXC transform', () => {
  const expectValid = (code: string, id = '/src/App.tsx') => {
    const lang = id.endsWith('.tsx')
      ? 'tsx'
      : id.endsWith('.ts')
        ? 'ts'
        : id.endsWith('.jsx')
          ? 'jsx'
          : 'js';
    expect(
      parseSync(id, code, {
        lang,
        sourceType: 'module',
      }).errors,
    ).toEqual([]);
  };
  const dependencyNames = (output: string, componentName = 'App') => {
    const component = output.indexOf(JSON.stringify(componentName));
    const match = output
      .slice(component < 0 ? output.length : component)
      .match(/dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s)?.[1];
    return new Set(match?.match(/[A-Za-z_$][\w$]*/g) || []);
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
    expect(reloaded).toContain('import.meta.hot.invalidate');
    expect(reloaded).toContain('import.meta.hot.accept');
  });

  it('avoids collisions in reload pragma helpers', () => {
    const result = transformSolidRefresh(
      '/* @refresh reload */ void _$decline;',
      '/src/Reloaded.tsx',
      { bundler: 'webpack5' },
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

  it('reserves referenced global names for every generated helper', () => {
    const result = transformSolidRefresh(
      `
        import { render } from 'solid-js/web';
        _$cleanup;
        export function App() {
          let ref;
          return <div ref={ref}>{_$component}{_$context}{_$refresh}{_$registry}{_$REGISTRY}{_props}{_arg}{App_1}</div>;
        }
        render(App, document.body);
      `,
      '/src/GlobalReferences.tsx',
    ).code;

    expect(result).toContain('$$component as _$component2');
    expect(result).toContain('$$context as _$context2');
    expect(result).toContain('$$refresh as _$refresh2');
    expect(result).toContain('$$registry as _$registry2');
    expect(result).toContain('const _$REGISTRY2 = _$registry2()');
    expect(result).toContain('const _$cleanup2 = render(');
    expect(result).toContain('const App_2 =');
    expect(result).toMatch(/_props2\s*=>/);
    expect(result).toMatch(/_arg2\s*=>/);
    expectValid(result, '/src/GlobalReferences.tsx');
  });

  it('reserves JSX use directive names for generated helpers', () => {
    const result = transformSolidRefresh(
      'export function App() { return <div use:_$component use:_props />; }',
      '/src/DirectiveReferences.tsx',
    ).code;

    expect(result).toContain('$$component as _$component2');
    expect(result).toMatch(/\b_props2\s*=>/);
    expect(result).toContain('const _props = _props2.v1');
    expectValid(result, '/src/DirectiveReferences.tsx');
  });

  it('does not reserve non-reference property names for generated helpers', () => {
    const result = transformSolidRefresh(
      `
        export function App() {
          let ref;
          const keys = { _$component: 1, _props: 2, _arg: 3, App_1: 4 };
          return <div ref={ref} data={keys} />;
        }
        export { App as _$context };
      `,
      '/src/PropertyNames.tsx',
    ).code;

    expect(result).toContain('$$component as _$component,');
    expect(result).toContain('$$context as _$context,');
    expect(result).toContain('const App_1 =');
    expect(result).toMatch(/\b_props\s*=>/);
    expect(result).toMatch(/\b_arg\s*=>/);
    expectValid(result, '/src/PropertyNames.tsx');
  });

  it('reserves runtime references inside TypeScript import-equals declarations', () => {
    const result = transformSolidRefresh(
      'import Alias = _$component.member; export const App = () => Alias;',
      '/src/ImportEquals.ts',
    ).code;

    expect(result).toContain('$$component as _$component2');
    expect(result).toContain('import Alias = _$component.member;');
    expectValid(result, '/src/ImportEquals.ts');
  });

  it('does not assign to TypeScript import-equals JSX refs', () => {
    const result = transformSolidRefresh(
      `import Foo = require('./foo'); export function App() { return <div ref={Foo} />; }`,
      '/src/ImportEqualsRef.tsx',
    ).code;

    expect(result).toContain('typeof Foo === "function"');
    expect(result).not.toContain('Foo = _arg');
    expectValid(result, '/src/ImportEqualsRef.tsx');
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

  it('matches Babel component eligibility and top-level context rules', () => {
    const result = transformSolidRefresh(
      `
        import { createContext } from 'solid-js';
        function FunctionComponent() {}
        const ArrowComponent = () => null;
        const ExpressionComponent = function () {};
        async function AsyncComponent() {}
        function* GeneratorComponent() {}
        function TooManyProps(a: unknown, b: unknown) {}
        function lowercase() {}
        const Context = createContext();
        function container() { const NestedContext = createContext(); }
      `,
      '/src/Eligibility.tsx',
    ).code;

    expect(result.match(/_\$component\(_\$REGISTRY/g)).toHaveLength(3);
    expect(result.match(/_\$context\(_\$REGISTRY/g)).toHaveLength(1);
    for (const name of [
      'AsyncComponent',
      'GeneratorComponent',
      'TooManyProps',
      'lowercase',
    ]) {
      expect(result).not.toContain(`_$REGISTRY, "${name}"`);
    }
    expect(result).not.toContain('_$REGISTRY, "NestedContext"');
    expectValid(result, '/src/Eligibility.tsx');
  });

  it('preserves function hoisting when imports follow statements', () => {
    const result = transformSolidRefresh(
      `App(); import { value } from './value'; export function App() { return value; }`,
      '/src/Hoisted.tsx',
    ).code;

    expect(result.indexOf('var App =')).toBeLessThan(result.indexOf('App();'));
    expectValid(result, '/src/Hoisted.tsx');
  });

  it('moves multiple hoisted functions in source order with source mappings', () => {
    const result = transformSolidRefresh(
      `
        First();
        export function First() { return Second(); }
        import value from './value';
        export default function Second() { return value; }
      `,
      '/src/Multiple.tsx',
    );
    const first = result.code.indexOf('var First =');
    const second = result.code.indexOf('var Second =');
    const call = result.code.indexOf('First();');
    const functionLine = result.code.slice(0, first).split('\n').length;

    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(call).toBeGreaterThan(second);
    expect(result.map.mappings.split(';')[functionLine - 1]).not.toBe('');
    expectValid(result.code, '/src/Multiple.tsx');
  });

  it('preserves hoisted order when the first function starts the file', () => {
    const result = transformSolidRefresh(
      'function First() {}\nfunction Second() {}',
      '/src/Ordered.tsx',
    ).code;

    expect(result.indexOf('var First =')).toBeLessThan(
      result.indexOf('var Second ='),
    );
    expectValid(result, '/src/Ordered.tsx');
  });

  it('preserves registration helper ordering around module effects', () => {
    const result = transformSolidRefresh(
      `mark('before');
export const First = () => <div />;
mark('between');
export const Second = () => <span />;`,
      '/src/OrderedEffects.tsx',
      { runtime: './custom-refresh' },
    ).code;
    const before = result.indexOf(`mark('before')`);
    const registry = result.indexOf('_$registry()');
    const firstTemplate = result.indexOf('const First_1 =');
    const between = result.indexOf(`mark('between')`);
    const secondTemplate = result.indexOf('const Second_1 =');

    expect(result).toContain('from "./custom-refresh"');
    expect(before).toBeLessThan(registry);
    expect(registry).toBeLessThan(firstTemplate);
    expect(firstTemplate).toBeLessThan(between);
    expect(between).toBeLessThan(secondTemplate);
    expectValid(result, '/src/OrderedEffects.tsx');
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

  it('does not add a leading blank line without a hashbang', () => {
    const result = transformSolidRefresh(
      'export const App = () => null;',
      '/src/App.tsx',
    ).code;

    expect(result.startsWith('import {')).toBe(true);
  });

  it('uses the configured bundler HMR API and runtime protocol', () => {
    const runtimes = [
      ['vite', 'import.meta.hot', true],
      ['esm', 'import.meta.hot', false],
      ['webpack5', 'import.meta.webpackHot', false],
      ['rspack-esm', 'import.meta.webpackHot', false],
      ['standard', 'module.hot', false],
    ] as const;
    for (const [bundler, hot, accepts] of runtimes) {
      const result = transformSolidRefresh(
        'export function App() {}',
        '/src/App.tsx',
        { bundler },
      ).code;

      expect(result).toContain(`if (${hot})`);
      expect(result).toContain(`_$refresh(${JSON.stringify(bundler)}, ${hot}`);
      expect(result.includes(`${hot}.accept()`)).toBe(accepts);
      expectValid(result, '/src/App.tsx');
    }
  });

  it('disposes top-level render and hydrate roots during replacement', () => {
    const result = transformSolidRefresh(
      `
        import { render, hydrate as mount } from 'solid-js/web';
        export function App() {}
        render(App, document.body);
        mount(App, document.body);
      `,
      '/src/Entry.tsx',
    ).code;

    expect(result).toMatch(/const _\$cleanup\d* = render\(/);
    expect(result).toMatch(/const _\$cleanup\d* = mount\(/);
    expect(
      result.match(/import\.meta\.hot\.dispose\(_\$cleanup\d*\)/g),
    ).toHaveLength(2);
    expectValid(result, '/src/Entry.tsx');
  });

  it('can disable top-level render disposal', () => {
    const source = `
      import { render } from 'solid-js/web';
      render(() => null, document.body);
    `;
    const result = transformSolidRefresh(source, '/src/Entry.tsx', {
      fixRender: false,
    }).code;

    expect(result).toBe(source);
  });

  it('keeps directive prologues before generated setup and hoisted functions', () => {
    const result = transformSolidRefresh(
      `"use client";\n"use strict";\nApp();\nexport function App() {}`,
      '/src/Directed.tsx',
    ).code;

    expect(result.startsWith('"use client";\n"use strict";\nimport {')).toBe(
      true,
    );
    expect(result.indexOf('"use strict"')).toBeLessThan(
      result.indexOf('var App ='),
    );
    expectValid(result, '/src/Directed.tsx');
  });

  it('registers contexts created through namespace imports', () => {
    const result = transformSolidRefresh(
      `import * as Solid from 'solid-js';\nexport const Context = Solid.createContext();`,
      '/src/Context.tsx',
    ).code;

    expect(result).toContain(
      '_$context(_$REGISTRY, "Context", Solid.createContext())',
    );
    expectValid(result, '/src/Context.tsx');
  });

  it('unwraps TypeScript namespace objects for context and render calls', () => {
    const result = transformSolidRefresh(
      `
        import * as Solid from 'solid-js';
        import * as Web from 'solid-js/web';
        export const Context = (Solid as typeof Solid).createContext();
        (Web as typeof Web).render(() => null, document.body);
      `,
      '/src/TypedNamespaces.tsx',
    ).code;

    expect(result).toContain('_$context(_$REGISTRY, "Context"');
    expect(result).toMatch(
      /const _\$cleanup\d* = \(Web as typeof Web\)\.render/,
    );
    expectValid(result, '/src/TypedNamespaces.tsx');
  });

  it('ignores noncomputed class field and accessor keys in dependencies', () => {
    const result = transformSolidRefresh(
      `
        const external = 1;
        const value = 2;
        export function App() {
          class Local {
            field = external;
            accessor other = value;
          }
          return Local;
        }
      `,
      '/src/Class.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toContain('external');
    expect(dependencies).toContain('value');
    expect(dependencies).not.toMatch(/\bfield\b/);
    expect(dependencies).not.toMatch(/\bother\b/);
  });

  it('avoids helper collisions with nested module-scoped var declarations', () => {
    const result = transformSolidRefresh(
      '{ var _$component = 1; }\nexport function App() {}',
      '/src/NestedVar.tsx',
    ).code;

    expect(result).toContain('$$component as _$component2');
    expectValid(result, '/src/NestedVar.tsx');
  });

  it('does not dispose calls to lexically shadowed render bindings', () => {
    const result = transformSolidRefresh(
      `
        import { render } from 'solid-js/web';
        export function App() {}
        {
          const render = (value: number) => value;
          render(1);
        }
        render(App, document.body);
      `,
      '/src/ShadowedRender.tsx',
    ).code;

    expect(result).toContain(
      'const render = (value: number) => value;\n          render(1);',
    );
    expect(result.match(/\.dispose\(_\$cleanup\d*\)/g)).toHaveLength(1);
    expectValid(result, '/src/ShadowedRender.tsx');
  });

  it('does not dispose render calls inside TypeScript namespaces', () => {
    const result = transformSolidRefresh(
      `
        import { render } from 'solid-js/web';
        namespace Local {
          function render() {}
          render();
        }
        render(() => null, document.body);
      `,
      '/src/Namespace.ts',
    ).code;

    expect(result).toContain('function render() {}\n          render();');
    expect(result.match(/\.dispose\(_\$cleanup\d*\)/g)).toHaveLength(1);
    expectValid(result, '/src/Namespace.ts');
  });

  it('matches Babel render boundaries for catch clauses and switch cases', async () => {
    const sources = [
      `import { render } from 'solid-js/web'; try {} catch (error) { render(() => null, document.body); }`,
      `import { render } from 'solid-js/web'; switch (kind) { case 1: render(() => null, document.body); }`,
    ];

    for (const source of sources) {
      const native = transformSolidRefresh(source, '/src/Boundary.ts').code;
      const reference = await babel.transformAsync(source, {
        filename: '/src/Boundary.ts',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['typescript'] },
        plugins: [[babelPlugin, { bundler: 'vite' }]],
      });

      expect(native.includes('.dispose(')).toBe(
        reference?.code?.includes('.dispose('),
      );
      expectValid(native, '/src/Boundary.ts');
    }
  });

  it('allocates render cleanup bindings against their containing scope', () => {
    const result = transformSolidRefresh(
      `
        import { render } from 'solid-js/web';
        export function App() {}
        {
          const _$cleanup = 'occupied';
          render(App, document.body);
        }
      `,
      '/src/CleanupBinding.tsx',
    ).code;

    expect(result).toContain('const _$cleanup2 = render(');
    expectValid(result, '/src/CleanupBinding.tsx');
  });

  it('keeps named class expression bindings out of dependencies', () => {
    const result = transformSolidRefresh(
      `
        const dep = 1;
        export function App() {
          const C = class Named {
            method() { return Named + dep; }
          };
          return C;
        }
      `,
      '/src/NamedClass.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toContain('dep');
    expect(dependencies).not.toMatch(/\bNamed\b/);
  });

  it('keeps static-block var bindings out of component function scope', () => {
    const result = transformSolidRefresh(
      `
        const value = 1;
        export function App() {
          class Local { static { var value = 2; console.log(value); } }
          return value;
        }
      `,
      '/src/StaticBlock.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toMatch(/\bvalue\b/);
  });

  it('splits JSX into refreshable components like the Babel transform', async () => {
    const source = `
      const value = 1;
      export default function view() {
        return <div>{value}</div>;
      }
    `;
    const native = transformSolidRefresh(source, '/src/JSX.tsx').code;
    const reference = (
      await babel.transformAsync(source, {
        filename: '/src/JSX.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [[babelPlugin, { bundler: 'vite' }]],
      })
    )?.code;

    expect(reference).toContain('JSX_view_1');
    expect(native).toContain('JSX_view_1');
    expect(native).toContain('$$component');
    expectValid(native, '/src/JSX.tsx');
  });

  it('passes lexically local JSX component bindings through generated props', () => {
    const result = transformSolidRefresh(
      `
        function Bar() { return null; }
        export function Foo() {
          const Bar = () => null;
          return <Bar />;
        }
      `,
      '/src/LocalJSX.tsx',
    ).code;

    expect(result).toMatch(/<Foo_1 v0=\{Bar\} \/>/);
    expect(result).toMatch(/<_props\d*\.v0 \/>/);
    expectValid(result, '/src/LocalJSX.tsx');
  });

  it('does not assign to const bindings when extracting JSX refs', () => {
    const result = transformSolidRefresh(
      `
        const ref = () => undefined;
        export function Foo() { return <div ref={ref} />; }
      `,
      '/src/ConstRef.tsx',
    ).code;

    expect(result).toContain('typeof ref === "function"');
    expect(result).not.toMatch(/\bref = _arg/);
    expectValid(result, '/src/ConstRef.tsx');
  });

  it('assigns mutable JSX refs that shadow outer const bindings', () => {
    const result = transformSolidRefresh(
      `
        const ref = () => undefined;
        export function Foo() {
          let ref;
          return <div ref={ref} />;
        }
      `,
      '/src/ShadowedRef.tsx',
    ).code;

    expect(result).toMatch(/\bref = _arg\d*/);
    expectValid(result, '/src/ShadowedRef.tsx');
  });

  it('assigns static-block var JSX refs that shadow outer const bindings', () => {
    const result = transformSolidRefresh(
      `
        const ref = () => undefined;
        class Owner {
          static {
            if (true) {
              var ref;
              <div ref={ref} />;
            }
          }
        }
      `,
      '/src/StaticBlockRef.tsx',
    ).code;

    expect(result).toMatch(/\bref = _arg\d*/);
    expectValid(result, '/src/StaticBlockRef.tsx');
  });

  it('assigns namespace var JSX refs that shadow outer const bindings', () => {
    const result = transformSolidRefresh(
      `
        const ref = () => undefined;
        namespace Local {
          var ref;
          export function view() { return <div ref={ref} />; }
        }
      `,
      '/src/NamespaceVarRef.tsx',
    ).code;

    expect(result).toMatch(/\bref = _arg\d*/);
    expectValid(result, '/src/NamespaceVarRef.tsx');
  });

  it('unwraps TypeScript expressions when extracting JSX refs', () => {
    const result = transformSolidRefresh(
      `
        export function Foo() {
          let ref: HTMLDivElement | undefined;
          return <div ref={ref as HTMLDivElement} />;
        }
      `,
      '/src/TypedRef.tsx',
    ).code;

    expect(result).toContain('typeof ref === "function"');
    expect(result).toMatch(/\bref = _arg\d*/);
    expect(result).not.toContain('typeof ref as HTMLDivElement');
    expectValid(result, '/src/TypedRef.tsx');
  });

  it('resolves const JSX refs inside TypeScript namespaces', () => {
    const result = transformSolidRefresh(
      `
        namespace Local {
          const ref = undefined;
          export function view() { return <div ref={ref} />; }
        }
      `,
      '/src/NamespaceRef.tsx',
    ).code;

    expect(result).toContain('typeof ref === "function"');
    expect(result).not.toMatch(/\bref = _arg\d*/);
    expectValid(result, '/src/NamespaceRef.tsx');
  });

  it('replaces both sides of non-self-closing local component elements', () => {
    const result = transformSolidRefresh(
      `
        export function Foo() {
          const Local = (props: { children?: unknown }) => props.children;
          return <Local>content</Local>;
        }
      `,
      '/src/PairedJSX.tsx',
    ).code;

    expect(result).toMatch(/<_props\d*\.v0>content<\/_props\d*\.v0>/);
    expectValid(result, '/src/PairedJSX.tsx');
  });

  it('wraps extracted direct JSX attribute values in expression containers', async () => {
    const source = 'function Foo() { return <div child=<Child /> />; }';
    const native = transformSolidRefresh(source, '/src/AttributeJSX.tsx').code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/AttributeJSX.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    expect(native).toMatch(/<div child=\{_props\d*\.v0\} \/>/);
    expect(reference?.code).toMatch(/<div child=\{_props\d*\.v0\} \/>/);
    expectValid(native, '/src/AttributeJSX.tsx');
    await expect(
      babel.transformAsync(native, {
        filename: '/src/AttributeJSX.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      }),
    ).resolves.toBeTruthy();
  });

  it('keeps nested JSX attribute expressions inside their source scope', async () => {
    const source = `
      export function App(props) {
        return <div><Show fallback={<span>{props.x}</span>} /></div>;
      }
    `;
    const native = transformSolidRefresh(
      source,
      '/src/NestedAttribute.tsx',
    ).code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/NestedAttribute.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    const appStart = native.indexOf('var App =');
    expect(appStart).toBeGreaterThan(-1);
    expect(native.slice(0, appStart)).not.toContain('props.x');
    expect(native.slice(appStart)).toContain('props.x');
    const spanComponent = native.match(
      /const ([A-Za-z_$][\w$]*) = [^\n]*<span>/,
    )?.[1];
    expect(spanComponent).toBeTruthy();
    expect(native.slice(appStart)).toContain(`<${spanComponent}`);
    for (const output of [native, reference?.code || '']) {
      expect(output.match(/\bprops\.x\b/g)).toHaveLength(1);
      expectValid(output, '/src/NestedAttribute.tsx');
    }
    await expect(
      babel.transformAsync(native, {
        filename: '/src/NestedAttribute.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      }),
    ).resolves.toBeTruthy();
  });

  it('extracts dollar-prefixed local JSX components in both transforms', async () => {
    const source = `
      export function App() {
        const $Foo = () => null;
        return <div><$Foo /></div>;
      }
    `;
    const native = transformSolidRefresh(
      source,
      '/src/DollarComponent.tsx',
    ).code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/DollarComponent.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });
    const outputs = [
      { code: native, component: native.indexOf('var App =') },
      {
        code: reference?.code || '',
        component: (reference?.code || '').indexOf('"App", function App'),
      },
    ];

    for (const output of outputs) {
      expect(output.component).toBeGreaterThan(-1);
      expect(output.code.slice(0, output.component)).not.toContain('$Foo');
      expect(output.code.slice(output.component)).toContain('v0={$Foo}');
      expectValid(output.code, '/src/DollarComponent.tsx');
    }
    await expect(
      babel.transformAsync(native, {
        filename: '/src/DollarComponent.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      }),
    ).resolves.toBeTruthy();
  });

  it('preserves nested JSX boundaries inside extracted expressions', async () => {
    const source = `
      const items = [1];
      export function App() {
        return <div><section>{items.map(x => <span>{x}</span>)}</section></div>;
      }
    `;
    const native = transformSolidRefresh(source, '/src/ExpressionJSX.tsx').code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/ExpressionJSX.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    for (const output of [native, reference?.code || '']) {
      const expression = output.indexOf('items.map');
      expect(expression).toBeGreaterThan(-1);
      expect(output.slice(expression, expression + 200)).not.toContain(
        '<span>',
      );
      expectValid(output, '/src/ExpressionJSX.tsx');
    }
    await expect(
      babel.transformAsync(native, {
        filename: '/src/ExpressionJSX.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      }),
    ).resolves.toBeTruthy();
  });

  it('uses Babel-compatible descriptive names for method JSX', () => {
    const result = transformSolidRefresh(
      `
        const object = { method() { return <div />; } };
        class Example { #private() { return <span />; } }
      `,
      '/src/Methods.tsx',
    ).code;

    expect(result).toContain('const JSX_method_1 =');
    expect(result).toContain('const JSX_private_1 =');
    expectValid(result, '/src/Methods.tsx');
  });

  it('deduplicates repeated JSX use directive bindings', async () => {
    const result = transformSolidRefresh(
      `
        function Foo() {
          return <><div use:action /><span use:action /></>;
        }
      `,
      '/src/RepeatedDirective.tsx',
    ).code;

    expect(result.match(/const action =/g)).toHaveLength(3);
    expectValid(result, '/src/RepeatedDirective.tsx');
    await expect(
      babel.transformAsync(result, {
        filename: '/src/RepeatedDirective.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      }),
    ).resolves.toBeTruthy();
  });

  it('ignores type-only renderer and context imports', () => {
    const result = transformSolidRefresh(
      `
        import type { createContext } from 'solid-js';
        import type * as web from 'solid-js/web';
        const Context = createContext();
        web.render(() => null, document.body);
      `,
      '/src/TypeImports.tsx',
    ).code;

    expect(result).toBe(
      `
        import type { createContext } from 'solid-js';
        import type * as web from 'solid-js/web';
        const Context = createContext();
        web.render(() => null, document.body);
      `,
    );
  });

  it('can disable JSX refresh splitting', () => {
    const result = transformSolidRefresh(
      'export default function view() { return <div />; }',
      '/src/NoJSX.tsx',
      { jsx: false },
    ).code;

    expect(result).not.toContain('JSX_view');
    expect(result).not.toContain('$$component');
  });

  it('tracks namespace dependencies in untouched JSX tags', async () => {
    const cases = [
      {
        filename: '/src/DisabledJSX.tsx',
        source: 'export function App() { return <Namespace.Widget />; }',
        options: { jsx: false },
        dependencies: new Set(['Namespace']),
      },
      {
        filename: '/src/SkippedNamespaceJSX.tsx',
        source:
          'export function App() { return /* @refresh jsx-skip */ <Namespace.Widget />; }',
        options: {},
        dependencies: new Set(['Namespace']),
      },
      {
        filename: '/src/LocalNamespaceJSX.tsx',
        source:
          'export function App() { const Namespace = { Widget: () => null }; return <Namespace.Widget />; }',
        options: { jsx: false },
        dependencies: new Set<string>(),
      },
    ];

    for (const { filename, source, options, dependencies } of cases) {
      const native = transformSolidRefresh(source, filename, options).code;
      const reference = await babel.transformAsync(source, {
        filename,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [[babelPlugin, { bundler: 'vite', ...options }]],
      });

      for (const output of [native, reference?.code || '']) {
        expect(dependencyNames(output)).toEqual(dependencies);
        expectValid(output, filename);
      }
      await expect(
        babel.transformAsync(native, {
          filename,
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ['jsx', 'typescript'] },
          presets: [[solid, { generate: 'dom' }]],
        }),
      ).resolves.toBeTruthy();
    }
  });

  it('keeps switch lexical bindings out of the enclosing dependency scope', () => {
    const result = transformSolidRefresh(
      `
        const kind = 1;
        const value = 2;
        export function App() {
          switch (kind) {
            case 1:
              let value = 3;
              console.log(value);
          }
          return value;
        }
      `,
      '/src/SwitchScope.tsx',
    ).code;
    const dependencies = result.match(
      /dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s,
    )?.[1];

    expect(dependencies).toContain('kind');
    expect(dependencies).toMatch(/\bvalue\b/);
  });

  it('tracks runtime TypeScript enum dependencies in both transforms', async () => {
    const source = `
      const external = 1;
      export function App() {
        enum E { "A" = external, B = A + 1, C = B + external }
        return E.C;
      }
    `;
    const native = transformSolidRefresh(source, '/src/Enum.tsx').code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/Enum.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });
    for (const output of [native, reference?.code || '']) {
      expect(dependencyNames(output)).toEqual(new Set(['external']));
      expectValid(output, '/src/Enum.tsx');
    }
  });

  it('tracks catch-pattern initializer and computed-key dependencies', async () => {
    const source = `
      const key = 'value';
      const fallback = 1;
      export function App() {
        try {} catch ({ [key]: value = fallback }) {
          return value;
        }
      }
    `;
    const native = transformSolidRefresh(source, '/src/CatchPattern.tsx').code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/CatchPattern.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    for (const output of [native, reference?.code || '']) {
      expect(dependencyNames(output)).toEqual(new Set(['key', 'fallback']));
      expectValid(output, '/src/CatchPattern.tsx');
    }
  });

  it('tracks TypeScript parameter-property initializers in both transforms', async () => {
    const source = `
      const external = 1;
      export function App() {
        class Local {
          constructor(public value = external) {}
        }
        return Local;
      }
    `;
    const native = transformSolidRefresh(
      source,
      '/src/ParameterProperty.tsx',
    ).code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/ParameterProperty.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });
    const dependencies = (output: string) => {
      const component = output.indexOf('"App", function App');
      const match = output
        .slice(component)
        .match(/dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s)?.[1];
      return new Set(match?.match(/[A-Za-z_$][\w$]*/g) || []);
    };

    for (const output of [native, reference?.code || '']) {
      expect(dependencies(output)).toEqual(new Set(['external']));
      expectValid(output, '/src/ParameterProperty.tsx');
    }
  });

  it('keeps body var bindings out of parameter initializer scopes', async () => {
    const source = `
      const external = 1;
      export function App(value = external) {
        var external;
        return value;
      }
    `;
    const native = transformSolidRefresh(
      source,
      '/src/ParameterScope.tsx',
    ).code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/ParameterScope.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    expect(dependencyNames(native)).toEqual(new Set(['external']));
    expect(dependencyNames(reference?.code || '')).toEqual(
      new Set(['external']),
    );
  });

  it('hoists static-block var bindings within the static block', async () => {
    const source = `
      export function App() {
        class Local {
          static { void x; var x; }
        }
        return Local;
      }
    `;
    const native = transformSolidRefresh(source, '/src/StaticVar.tsx').code;
    const reference = await babel.transformAsync(source, {
      filename: '/src/StaticVar.tsx',
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[babelPlugin, { bundler: 'vite' }]],
    });

    expect(dependencyNames(native)).toEqual(new Set());
    expect(dependencyNames(reference?.code || '')).toEqual(new Set());
    expectValid(native, '/src/StaticVar.tsx');
  });

  it('keeps implicit arguments local to non-arrow functions', async () => {
    const transformBoth = async (source: string, filename: string) => {
      const native = transformSolidRefresh(source, filename).code;
      const reference = await babel.transformAsync(source, {
        filename,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [[babelPlugin, { bundler: 'vite' }]],
      });
      return [native, reference?.code || ''];
    };

    const functions = await transformBoth(
      `
        export function App(value = arguments[0]) {
          const object = { method() { return arguments[0]; } };
          class Local { method() { return arguments[0]; } }
          return arguments.length + object.method() + new Local().method() + value;
        }
      `,
      '/src/FunctionArguments.tsx',
    );
    for (const output of functions) {
      expect(dependencyNames(output)).toEqual(new Set());
      expectValid(output, '/src/FunctionArguments.tsx');
    }

    const arrows = await transformBoth(
      'export const App = (value = arguments[0]) => value;',
      '/src/ArrowArguments.tsx',
    );
    for (const output of arrows) {
      expect(dependencyNames(output)).toEqual(new Set(['arguments']));
      expectValid(output, '/src/ArrowArguments.tsx');
    }
  });

  it('does not register ambient TypeScript function declarations', () => {
    const result = transformSolidRefresh(
      'declare function App(): unknown;',
      '/src/Ambient.ts',
    ).code;

    expect(result).toBe('declare function App(): unknown;');
    expect(result).not.toContain('$$component');
  });

  it('preserves TypeScript component overload groups', () => {
    const plainSource = `export function App(value: string): null;
export function App(value: number): null;
export function App(value: string | number) { return null; }`;
    expect(transformSolidRefresh(plainSource, '/src/Overloads.ts').code).toBe(
      plainSource,
    );

    const signatureOne =
      'export function App(props: { value: string }): JSX.Element;';
    const signatureTwo =
      'export function App(props: { value: number }): JSX.Element;';
    const implementation =
      'export function App(props: { value: string | number })';
    const result = transformSolidRefresh(
      `${signatureOne}\n${signatureTwo}\n${implementation} { return <div>{props.value}</div>; }`,
      '/src/Overloads.tsx',
    ).code;
    const signatureOneIndex = result.indexOf(signatureOne);
    const signatureTwoIndex = result.indexOf(signatureTwo);
    const implementationIndex = result.indexOf(implementation);

    expect(signatureOneIndex).toBeGreaterThan(-1);
    expect(signatureTwoIndex).toBeGreaterThan(signatureOneIndex);
    expect(implementationIndex).toBeGreaterThan(signatureTwoIndex);
    expect(result.slice(signatureOneIndex, implementationIndex)).not.toContain(
      'const ',
    );
    expect(result).not.toContain('var App =');
    expect(result).not.toContain('"App", function App');
    expect(result).toContain('"App_1"');
    expectValid(result, '/src/Overloads.tsx');
  });

  it('honors JSX skip comments', () => {
    const result = transformSolidRefresh(
      'export default function view() { return /* @refresh jsx-skip */ <div />; }',
      '/src/SkippedJSX.tsx',
    ).code;

    expect(result).not.toContain('JSX_view');
    expect(result).not.toContain('$$component');
  });

  it('matches Babel dependencies after JSX expression extraction', async () => {
    const sources = [
      'const external = 1; function Foo() { const Local = () => null; return <><Local /><Bar /></>; }',
      'const ref = () => {}; function Foo() { return <div ref={ref} use:action={value} />; }',
      'function Foo() { return <Local.Component value={x} />; }',
      'function Foo() { return <div {...props}>{...items}</div>; }',
    ];
    const dependencies = (output: string) => {
      const component = output.indexOf('"Foo", function Foo');
      const match = output
        .slice(component)
        .match(/dependencies:\s*\(\)\s*=>\s*\(\{([^}]*)\}\)/s)?.[1];
      return new Set(match?.match(/[A-Za-z_$][\w$]*/g) || []);
    };

    for (const source of sources) {
      const native = transformSolidRefresh(
        source,
        '/src/Dependencies.tsx',
      ).code;
      const reference = (
        await babel.transformAsync(source, {
          filename: '/src/Dependencies.tsx',
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ['jsx', 'typescript'] },
          plugins: [[babelPlugin, { bundler: 'vite' }]],
        })
      )?.code;

      expect(dependencies(native)).toEqual(dependencies(reference || ''));
    }
  });

  it('emits JSX that the Solid compiler can lower', async () => {
    const sources = [
      'function Foo() { const Local = p => p.children; return <Local><span>{value}</span></Local>; }',
      'function Foo() { let ref; return <div ref={ref} use:action={value} {...props}>{...items}</div>; }',
      'function Foo() { return <Namespace.Component child={<Other />} />; }',
    ];

    for (const source of sources) {
      const native = transformSolidRefresh(source, '/src/Lower.tsx').code;
      const lowered = await babel.transformAsync(native, {
        filename: '/src/Lower.tsx',
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'dom' }]],
      });

      expect(lowered?.code).toBeTruthy();
      expect(lowered?.code).not.toMatch(/["']\/\*@refresh jsx-skip\*\/["']/);
      expect(
        parseSync('/src/Lower.js', lowered?.code || '', {
          lang: 'js',
          sourceType: 'module',
        }).errors,
      ).toEqual([]);
    }
  });

  it('keeps the OXC parser optional for non-OXC consumers', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );

    expect(packageJson.dependencies).not.toHaveProperty('oxc-parser');
    expect(packageJson.optionalDependencies).toMatchObject({
      'oxc-parser': '0.139.0',
    });
  });
});
