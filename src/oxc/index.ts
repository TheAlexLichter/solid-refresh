import MagicString from 'magic-string';
import { parseSync, visitorKeys } from 'oxc-parser';
import { isAbsolute, relative } from 'node:path';
import { xxHash32 } from '../babel/core/xxhash32';

export interface RefreshTransformOptions {
  runtime?: string;
}

function isRefreshComponent(name: string, node: any): boolean {
  return (
    /^[A-Z]/.test(name) &&
    !node.async &&
    !node.generator &&
    (node.params?.length ?? 0) < 2
  );
}

function signature(value: string): string {
  return xxHash32(value).toString(16);
}

function dependenciesOf(node: any): string[] {
  const bindingNodes = new WeakSet<object>();
  type Scope = { parent?: Scope; bindings: Set<string> };

  const bind = (scope: Scope, pattern: any) => {
    if (!pattern) return;
    if (pattern.type === 'Identifier') {
      scope.bindings.add(pattern.name);
      bindingNodes.add(pattern);
    } else if (pattern.type === 'RestElement') bind(scope, pattern.argument);
    else if (pattern.type === 'AssignmentPattern') bind(scope, pattern.left);
    else if (pattern.type === 'ArrayPattern') {
      pattern.elements.forEach((element: any) => bind(scope, element));
    } else if (pattern.type === 'ObjectPattern') {
      pattern.properties.forEach((property: any) =>
        bind(
          scope,
          property.type === 'RestElement' ? property.argument : property.value,
        ),
      );
    }
  };

  const declaration = (scope: Scope, statement: any, includeVar: boolean) => {
    const current = statement?.declaration || statement;
    if (current?.type === 'VariableDeclaration') {
      if (includeVar || current.kind !== 'var') {
        current.declarations.forEach((item: any) => bind(scope, item.id));
      }
    } else if (
      current?.type === 'FunctionDeclaration' ||
      current?.type === 'ClassDeclaration'
    ) {
      bind(scope, current.id);
    }
  };

  const collectFunctionVars = (current: any, scope: Scope) => {
    if (!current || typeof current !== 'object') return;
    if (
      current !== node &&
      /^(ArrowFunctionExpression|Function(Expression|Declaration))$/.test(
        current.type,
      )
    ) {
      return;
    }
    if (current.type === 'VariableDeclaration' && current.kind === 'var') {
      current.declarations.forEach((item: any) => bind(scope, item.id));
    }
    for (const key of (visitorKeys as Record<string, string[]>)[current.type] ||
      []) {
      const value = current[key];
      if (Array.isArray(value))
        value.forEach(child => collectFunctionVars(child, scope));
      else collectFunctionVars(value, scope);
    }
  };

  const dependencies = new Set<string>();
  const isBound = (scope: Scope | undefined, name: string): boolean => {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return true;
    }
    return false;
  };
  const isReference = (current: any, parent?: any, key?: string) =>
    !bindingNodes.has(current) &&
    !(
      (parent?.type === 'MemberExpression' &&
        key === 'property' &&
        !parent.computed) ||
      (parent?.type === 'Property' && key === 'key' && !parent.computed) ||
      (parent?.type === 'MethodDefinition' &&
        key === 'key' &&
        !parent.computed) ||
      (parent?.type === 'LabeledStatement' && key === 'label') ||
      ((parent?.type === 'BreakStatement' ||
        parent?.type === 'ContinueStatement') &&
        key === 'label') ||
      parent?.type === 'MetaProperty'
    );

  const visitFunction = (current: any, parentScope?: Scope) => {
    const scope: Scope = { parent: parentScope, bindings: new Set() };
    bind(scope, current.id);
    current.params?.forEach((parameter: any) => bind(scope, parameter));
    collectFunctionVars(current.body, scope);
    current.params?.forEach((parameter: any) =>
      visit(parameter, scope, current, 'params'),
    );
    visit(current.body, scope, current, 'body');
  };
  const visit = (current: any, scope: Scope, parent?: any, key?: string) => {
    if (!current || typeof current !== 'object') return;
    if (/^TS/.test(current.type)) {
      if (
        /^(TSAsExpression|TSInstantiationExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion)$/.test(
          current.type,
        )
      ) {
        visit(current.expression, scope, current, 'expression');
      }
      return;
    }
    if (
      /^(ArrowFunctionExpression|Function(Expression|Declaration))$/.test(
        current.type,
      )
    ) {
      visitFunction(current, scope);
      return;
    }
    if (current.type === 'BlockStatement') {
      const blockScope: Scope = { parent: scope, bindings: new Set() };
      current.body.forEach((statement: any) =>
        declaration(blockScope, statement, false),
      );
      current.body.forEach((statement: any) =>
        visit(statement, blockScope, current, 'body'),
      );
      return;
    }
    if (current.type === 'CatchClause') {
      const catchScope: Scope = { parent: scope, bindings: new Set() };
      bind(catchScope, current.param);
      visit(current.body, catchScope, current, 'body');
      return;
    }
    if (current.type === 'VariableDeclaration') {
      current.declarations.forEach((item: any) => bind(scope, item.id));
    }
    if (current.type === 'Identifier') {
      if (isReference(current, parent, key) && !isBound(scope, current.name)) {
        dependencies.add(current.name);
      }
      return;
    }
    for (const childKey of (visitorKeys as Record<string, string[]>)[
      current.type
    ] || []) {
      const value = current[childKey];
      if (Array.isArray(value)) {
        value.forEach(child => visit(child, scope, current, childKey));
      } else visit(value, scope, current, childKey);
    }
  };

  visitFunction(node);
  return [...dependencies];
}

export function transformSolidRefresh(
  code: string,
  id: string,
  options: RefreshTransformOptions = {},
) {
  const runtime = options.runtime || 'solid-refresh';
  const lang = /\.[mc]?tsx?$/i.test(id)
    ? /\.[mc]?tsx$/i.test(id)
      ? 'tsx'
      : 'ts'
    : /\.[mc]?jsx$/i.test(id)
      ? 'jsx'
      : 'js';
  const parsed = parseSync(id, code, { lang, sourceType: 'module' });
  const magic = new MagicString(code);
  if (/@refresh\s+skip/.test(code)) {
    return {
      code,
      map: magic.generateMap({ hires: true, source: id, includeContent: true }),
    };
  }
  if (parsed.errors.length) {
    return {
      code,
      map: magic.generateMap({ hires: true, source: id, includeContent: true }),
    };
  }

  if (/@refresh\s+reload/.test(code)) {
    magic.prepend(
      `import { $$decline as _$decline } from ${JSON.stringify(runtime)};\n`,
    );
    magic.append(
      '\nif (import.meta.hot) {\n  _$decline("vite", import.meta.hot);\n  import.meta.hot.accept();\n}\n',
    );
    return {
      code: magic.toString(),
      map: magic.generateMap({ hires: true, source: id, includeContent: true }),
    };
  }

  const body = parsed.program.body as any[];
  const createContextBindings = new Set<string>();
  let insertionPoint = 0;
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') continue;
    insertionPoint = statement.end;
    if (
      statement.source.value !== 'solid-js' &&
      statement.source.value !== 'solid-js/web'
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === 'ImportSpecifier' &&
        (specifier.imported.name || specifier.imported.value) ===
          'createContext'
      ) {
        createContextBindings.add(specifier.local.name);
      }
    }
  }

  const hoisted: string[] = [];
  let registrations = 0;
  const granular = /@refresh\s+granular/.test(code);
  const location = (node: any) => {
    const before = code.slice(0, node.start);
    const lines = before.split('\n');
    const filename = (
      isAbsolute(id) ? relative(process.cwd(), id) : id
    ).replaceAll('\\', '/');
    return `${filename}:${lines.length}:${lines[lines.length - 1].length}`;
  };
  const registrationOptions = (node: any) => {
    const fields = [`location: ${JSON.stringify(location(node))}`];
    if (granular) {
      fields.push(
        `signature: ${JSON.stringify(signature(code.slice(node.start, node.end)))}`,
      );
      const dependencies = dependenciesOf(node);
      if (dependencies.length) {
        fields.push(`dependencies: () => ({ ${dependencies.join(', ')} })`);
      }
    }
    return `{ ${fields.join(', ')} }`;
  };
  const wrapFunction = (
    node: any,
    statement: any,
    exportKind?: 'named' | 'default',
    forcedName?: string,
    registrationName?: string,
  ) => {
    const name = node.id?.name || forcedName;
    const eligible = forcedName
      ? !node.async && !node.generator && (node.params?.length ?? 0) < 2
      : name && isRefreshComponent(name, node);
    if (!name || !eligible) return;
    const component = code.slice(node.start, node.end);
    hoisted.push(
      `var ${name} = _$component(_$REGISTRY, ${JSON.stringify(registrationName || name)}, ${component}, ${registrationOptions(node)});`,
    );
    if (exportKind === 'named')
      magic.overwrite(statement.start, statement.end, `export { ${name} };`);
    else if (exportKind === 'default') {
      magic.overwrite(
        statement.start,
        statement.end,
        `export default ${name};`,
      );
    } else magic.remove(statement.start, statement.end);
    registrations++;
  };

  const visitVariableDeclaration = (declaration: any) => {
    for (const declarator of declaration.declarations) {
      if (declarator.id?.type !== 'Identifier' || !declarator.init) continue;
      const name = declarator.id.name;
      const init = declarator.init;
      if (
        (init.type === 'ArrowFunctionExpression' ||
          init.type === 'FunctionExpression') &&
        isRefreshComponent(name, init)
      ) {
        magic.appendLeft(
          init.start,
          `_$component(_$REGISTRY, ${JSON.stringify(name)}, `,
        );
        magic.appendRight(init.end, `, ${registrationOptions(init)})`);
        registrations++;
        continue;
      }
      if (
        init.type === 'CallExpression' &&
        init.callee.type === 'Identifier' &&
        createContextBindings.has(init.callee.name)
      ) {
        magic.appendLeft(
          init.start,
          `_$context(_$REGISTRY, ${JSON.stringify(name)}, `,
        );
        magic.appendRight(init.end, ')');
        registrations++;
      }
    }
  };

  for (const statement of body) {
    if (statement.type === 'FunctionDeclaration') {
      wrapFunction(statement, statement);
    } else if (statement.type === 'VariableDeclaration') {
      visitVariableDeclaration(statement);
    } else if (
      statement.type === 'ExportNamedDeclaration' &&
      statement.declaration
    ) {
      if (statement.declaration.type === 'FunctionDeclaration') {
        wrapFunction(statement.declaration, statement, 'named');
      } else if (statement.declaration.type === 'VariableDeclaration') {
        visitVariableDeclaration(statement.declaration);
      }
    } else if (
      statement.type === 'ExportDefaultDeclaration' &&
      statement.declaration?.type === 'FunctionDeclaration'
    ) {
      wrapFunction(
        statement.declaration,
        statement,
        'default',
        undefined,
        undefined,
      );
    }
  }

  if (registrations) {
    magic.appendLeft(
      insertionPoint,
      `\nimport {
  $$component as _$component,
  $$context as _$context,
  $$refresh as _$refresh,
  $$registry as _$registry,
} from ${JSON.stringify(runtime)};
const _$REGISTRY = _$registry();
${hoisted.join('\n')}
`,
    );
    magic.append(
      '\nif (import.meta.hot) {\n  _$refresh("vite", import.meta.hot, _$REGISTRY);\n  import.meta.hot.accept();\n}\n',
    );
  } else {
    return {
      code,
      map: magic.generateMap({ hires: true, source: id, includeContent: true }),
    };
  }
  return {
    code: magic.toString(),
    map: magic.generateMap({ hires: true, source: id, includeContent: true }),
  };
}
