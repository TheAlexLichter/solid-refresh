import MagicString from 'magic-string';
import { parseSync, visitorKeys } from 'oxc-parser';
import {
  createRefreshLocation,
  createRefreshSignature,
  hasRefreshDirective,
  isRefreshComponent,
} from '../shared/refresh';

export type RefreshRuntimeType =
  | 'esm'
  | 'vite'
  | 'standard'
  | 'webpack5'
  | 'rspack-esm';

export interface RefreshTransformOptions {
  runtime?: string;
  jsx?: boolean;
  granular?: boolean;
  bundler?: RefreshRuntimeType;
  fixRender?: boolean;
}

function hotExpression(bundler: RefreshRuntimeType): string {
  if (bundler === 'vite' || bundler === 'esm') return 'import.meta.hot';
  if (bundler === 'webpack5' || bundler === 'rspack-esm') {
    return 'import.meta.webpackHot';
  }
  return 'module.hot';
}

function sourceNames(root: any): Set<string> {
  const names = new Set<string>();
  const bindingNodes = new WeakSet<object>();
  const bind = (pattern: any) => {
    if (!pattern) return;
    if (pattern.type === 'Identifier') {
      names.add(pattern.name);
      bindingNodes.add(pattern);
    } else if (pattern.type === 'RestElement') bind(pattern.argument);
    else if (pattern.type === 'AssignmentPattern') bind(pattern.left);
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(bind);
    else if (pattern.type === 'ObjectPattern') {
      pattern.properties.forEach((property: any) =>
        bind(
          property.type === 'RestElement' ? property.argument : property.value,
        ),
      );
    }
  };
  const isReference = (current: any, parent?: any, key?: string) =>
    !(
      bindingNodes.has(current) ||
      /^(Import(Default|Namespace)?Specifier)$/.test(parent?.type) ||
      /^Export.*Specifier$/.test(parent?.type) ||
      (parent?.type === 'MemberExpression' &&
        key === 'property' &&
        !parent.computed) ||
      (parent?.type === 'Property' && key === 'key' && !parent.computed) ||
      ((parent?.type === 'MethodDefinition' ||
        parent?.type === 'PropertyDefinition' ||
        parent?.type === 'AccessorProperty') &&
        key === 'key' &&
        !parent.computed) ||
      (parent?.type === 'LabeledStatement' && key === 'label') ||
      ((parent?.type === 'BreakStatement' ||
        parent?.type === 'ContinueStatement') &&
        key === 'label') ||
      parent?.type === 'MetaProperty'
    );
  const reserveTSValueRoot = (current: any): void => {
    if (current?.type === 'Identifier') {
      names.add(current.name);
    } else if (current?.type === 'TSQualifiedName') {
      reserveTSValueRoot(current.left);
    }
  };
  const visit = (current: any, parent?: any, key?: string) => {
    if (!current || typeof current !== 'object') return;
    if (current.type === 'ImportDeclaration') {
      current.specifiers.forEach((specifier: any) => bind(specifier.local));
    } else if (current.type === 'VariableDeclaration') {
      current.declarations.forEach((item: any) => bind(item.id));
    } else if (
      /^(Function|Class)(Expression|Declaration)$/.test(current.type)
    ) {
      bind(current.id);
      current.params?.forEach(bind);
    } else if (current.type === 'CatchClause') {
      bind(current.param);
    } else if (
      /^(TSDeclareFunction|TSEnumDeclaration|TSImportEqualsDeclaration|TSModuleDeclaration)$/.test(
        current.type,
      )
    ) {
      bind(current.id);
      current.params?.forEach(bind);
    }
    if (current.type === 'Identifier') {
      if (isReference(current, parent, key)) names.add(current.name);
      return;
    }
    if (current.type === 'JSXIdentifier') {
      if (
        (parent?.type === 'JSXMemberExpression' && key === 'object') ||
        (parent?.type === 'JSXNamespacedName' &&
          key === 'name' &&
          parent.namespace.name === 'use') ||
        ((parent?.type === 'JSXOpeningElement' ||
          parent?.type === 'JSXClosingElement') &&
          key === 'name' &&
          /^[A-Z_$]/.test(current.name))
      ) {
        names.add(current.name);
      }
      return;
    }
    if (/^TS/.test(current.type)) {
      if (
        /^(TSAsExpression|TSInstantiationExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion)$/.test(
          current.type,
        )
      ) {
        visit(current.expression, current, 'expression');
      } else if (current.type === 'TSModuleDeclaration') {
        visit(current.body, current, 'body');
      } else if (current.type === 'TSModuleBlock') {
        current.body.forEach((statement: any) =>
          visit(statement, current, 'body'),
        );
      } else if (current.type === 'TSEnumDeclaration') {
        current.body?.members?.forEach((member: any) =>
          visit(member.initializer, member, 'initializer'),
        );
      } else if (current.type === 'TSImportEqualsDeclaration') {
        reserveTSValueRoot(current.moduleReference);
      } else if (current.type === 'TSExportAssignment') {
        visit(current.expression, current, 'expression');
      } else if (current.type === 'TSParameterProperty') {
        bind(current.parameter);
        visit(current.parameter, current, 'parameter');
      }
      return;
    }
    for (const key of (visitorKeys as Record<string, string[]>)[current.type] ||
      []) {
      const value = current[key];
      if (Array.isArray(value)) {
        value.forEach(child => visit(child, current, key));
      } else visit(value, current, key);
    }
  };
  visit(root);
  return names;
}

function parserLanguage(id: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  const extension = id.replace(/\?.*$/, '').match(/\.([cm]?[jt]sx?)$/i)?.[1];
  if (!extension) return 'js';
  if (extension.toLowerCase().endsWith('tsx')) return 'tsx';
  if (extension.toLowerCase().endsWith('jsx')) return 'jsx';
  if (extension.toLowerCase().endsWith('ts')) return 'ts';
  return 'js';
}

function unwrapExpression(node: any): any {
  if (
    /^(ParenthesizedExpression|TSAsExpression|TSInstantiationExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion)$/.test(
      node?.type,
    )
  ) {
    return unwrapExpression(node.expression);
  }
  return node;
}

function programBindings(body: any[]): Set<string> {
  const bindings = new Set<string>();
  const bind = (pattern: any) => {
    if (!pattern) return;
    if (pattern.type === 'Identifier') bindings.add(pattern.name);
    else if (pattern.type === 'RestElement') bind(pattern.argument);
    else if (pattern.type === 'AssignmentPattern') bind(pattern.left);
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(bind);
    else if (pattern.type === 'ObjectPattern') {
      pattern.properties.forEach((property: any) =>
        bind(
          property.type === 'RestElement' ? property.argument : property.value,
        ),
      );
    }
  };
  const visitDeclaration = (declaration: any) => {
    if (declaration?.type === 'VariableDeclaration') {
      declaration.declarations.forEach((item: any) => bind(item.id));
    } else if (
      declaration?.type === 'FunctionDeclaration' ||
      declaration?.type === 'ClassDeclaration' ||
      declaration?.type === 'TSEnumDeclaration' ||
      declaration?.type === 'TSImportEqualsDeclaration' ||
      declaration?.type === 'TSModuleDeclaration'
    ) {
      bind(declaration.id);
    }
  };
  const collectModuleVars = (current: any) => {
    if (!current || typeof current !== 'object') return;
    if (
      /^(ArrowFunctionExpression|Function(Expression|Declaration)|Class(Expression|Declaration)|TSModuleDeclaration)$/.test(
        current.type,
      )
    ) {
      return;
    }
    if (current.type === 'VariableDeclaration' && current.kind === 'var') {
      current.declarations.forEach((item: any) => bind(item.id));
    }
    for (const key of (visitorKeys as Record<string, string[]>)[current.type] ||
      []) {
      const value = current[key];
      if (Array.isArray(value)) value.forEach(collectModuleVars);
      else collectModuleVars(value);
    }
  };

  for (const statement of body) {
    if (statement.type === 'ImportDeclaration') {
      statement.specifiers.forEach((specifier: any) => bind(specifier.local));
    } else if (
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration'
    ) {
      visitDeclaration(statement.declaration);
    } else {
      visitDeclaration(statement);
    }
    collectModuleVars(statement);
  }
  return bindings;
}

function uniqueBinding(bindings: Set<string>, preferred: string): string {
  let name = preferred;
  let index = 2;
  while (bindings.has(name)) name = `${preferred}${index++}`;
  bindings.add(name);
  return name;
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
    } else if (pattern.type === 'TSParameterProperty') {
      bind(scope, pattern.parameter);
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
      current?.type === 'ClassDeclaration' ||
      current?.type === 'TSEnumDeclaration'
    ) {
      bind(scope, current.id);
    }
  };

  const collectFunctionVars = (current: any, scope: Scope) => {
    if (!current || typeof current !== 'object') return;
    if (
      current !== node &&
      /^(ArrowFunctionExpression|Function(Expression|Declaration)|Class(Expression|Declaration))$/.test(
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
    !(
      bindingNodes.has(current) ||
      (parent?.type === 'MemberExpression' &&
        key === 'property' &&
        !parent.computed) ||
      (parent?.type === 'Property' && key === 'key' && !parent.computed) ||
      (parent?.type === 'MethodDefinition' &&
        key === 'key' &&
        !parent.computed) ||
      ((parent?.type === 'PropertyDefinition' ||
        parent?.type === 'AccessorProperty') &&
        key === 'key' &&
        !parent.computed) ||
      (parent?.type === 'LabeledStatement' && key === 'label') ||
      ((parent?.type === 'BreakStatement' ||
        parent?.type === 'ContinueStatement') &&
        key === 'label') ||
      parent?.type === 'MetaProperty'
    );

  const visitFunction = (current: any, parentScope?: Scope) => {
    const parameterScope: Scope = {
      parent: parentScope,
      bindings: new Set(),
    };
    bind(parameterScope, current.id);
    if (current.type !== 'ArrowFunctionExpression') {
      parameterScope.bindings.add('arguments');
    }
    current.params?.forEach((parameter: any) =>
      bind(parameterScope, parameter),
    );
    current.params?.forEach((parameter: any) =>
      visit(parameter, parameterScope, current, 'params'),
    );
    const bodyScope: Scope = {
      parent: parameterScope,
      bindings: new Set(),
    };
    collectFunctionVars(current.body, bodyScope);
    visit(current.body, bodyScope, current, 'body');
  };
  const visit = (current: any, scope: Scope, parent?: any, key?: string) => {
    if (!current || typeof current !== 'object') return;
    if (/^TS/.test(current.type)) {
      if (current.type === 'TSEnumDeclaration') {
        bind(scope, current.id);
        const enumScope: Scope = { parent: scope, bindings: new Set() };
        current.body?.members?.forEach((member: any) => {
          if (
            member.id?.type === 'Literal' &&
            typeof member.id.value === 'string'
          ) {
            enumScope.bindings.add(member.id.value);
          } else {
            bind(enumScope, member.id);
          }
        });
        current.body?.members?.forEach((member: any) =>
          visit(member.initializer, enumScope, member, 'initializer'),
        );
      } else if (current.type === 'TSParameterProperty') {
        bind(scope, current.parameter);
        visit(current.parameter, scope, current, 'parameter');
      } else if (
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
    if (
      current.type === 'ClassExpression' ||
      current.type === 'ClassDeclaration'
    ) {
      const classScope: Scope = { parent: scope, bindings: new Set() };
      bind(classScope, current.id);
      for (const childKey of (visitorKeys as Record<string, string[]>)[
        current.type
      ] || []) {
        const value = current[childKey];
        if (Array.isArray(value)) {
          value.forEach(child => visit(child, classScope, current, childKey));
        } else visit(value, classScope, current, childKey);
      }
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
      visit(current.param, catchScope, current, 'param');
      visit(current.body, catchScope, current, 'body');
      return;
    }
    if (current.type === 'SwitchStatement') {
      const switchScope: Scope = { parent: scope, bindings: new Set() };
      current.cases.forEach((switchCase: any) =>
        switchCase.consequent.forEach((statement: any) =>
          declaration(switchScope, statement, false),
        ),
      );
      visit(current.discriminant, scope, current, 'discriminant');
      current.cases.forEach((switchCase: any) =>
        visit(switchCase, switchScope, current, 'cases'),
      );
      return;
    }
    if (current.type === 'StaticBlock') {
      const staticScope: Scope = { parent: scope, bindings: new Set() };
      collectFunctionVars(current, staticScope);
      current.body.forEach((statement: any) =>
        declaration(staticScope, statement, false),
      );
      current.body.forEach((statement: any) =>
        visit(statement, staticScope, current, 'body'),
      );
      return;
    }
    if (current.type === 'ForStatement') {
      const loopScope: Scope = { parent: scope, bindings: new Set() };
      visit(current.init, loopScope, current, 'init');
      visit(current.test, loopScope, current, 'test');
      visit(current.update, loopScope, current, 'update');
      visit(current.body, loopScope, current, 'body');
      return;
    }
    if (
      current.type === 'ForInStatement' ||
      current.type === 'ForOfStatement'
    ) {
      const loopScope: Scope = { parent: scope, bindings: new Set() };
      visit(current.right, scope, current, 'right');
      visit(current.left, loopScope, current, 'left');
      visit(current.body, loopScope, current, 'body');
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
    if (current.type === 'JSXIdentifier') {
      if (
        parent?.type === 'JSXMemberExpression' &&
        key === 'object' &&
        !isBound(scope, current.name)
      ) {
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
  const bundler = options.bundler || 'vite';
  const hot = hotExpression(bundler);
  const parsed = parseSync(id, code, {
    lang: parserLanguage(id),
    sourceType: 'module',
  });
  const magic = new MagicString(code);
  const result = (output = code) => ({
    code: output,
    map: magic.generateMap({ hires: true, source: id, includeContent: true }),
  });
  const comments = parsed.comments.map(comment => comment.value);
  if (hasRefreshDirective(comments, 'skip') || parsed.errors.length) {
    return result();
  }

  const body = parsed.program.body as any[];
  let insertionPoint = parsed.program.hashbang?.end ?? 0;
  for (const statement of body) {
    if (statement.type !== 'ExpressionStatement' || !statement.directive) break;
    insertionPoint = statement.end;
  }
  const insertAfterPrologue = (content: string) => {
    magic.appendLeft(insertionPoint, `${insertionPoint ? '\n' : ''}${content}`);
  };

  const bindings = programBindings(body);
  const reservedNames = sourceNames(parsed.program);
  const createContextBindings = new Set<string>();
  const createContextNamespaces = new Set<string>();
  const renderBindings = new Set<string>();
  const renderNamespaces = new Set<string>();
  const contextProperties = new Set(['createContext']);
  const renderProperties = new Set(['render', 'hydrate']);
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (statement.importKind === 'type' || statement.importKind === 'typeof') {
      continue;
    }
    const source = statement.source.value;
    const providesContext = source === 'solid-js' || source === 'solid-js/web';
    const providesRender = source === 'solid-js/web';
    if (!(providesContext || providesRender)) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        if (providesContext) createContextNamespaces.add(specifier.local.name);
        if (providesRender) renderNamespaces.add(specifier.local.name);
      } else if (
        specifier.type === 'ImportSpecifier' &&
        specifier.importKind !== 'type'
      ) {
        const imported = specifier.imported.name || specifier.imported.value;
        if (providesContext && imported === 'createContext') {
          createContextBindings.add(specifier.local.name);
        }
        if (
          providesRender &&
          (imported === 'render' || imported === 'hydrate')
        ) {
          renderBindings.add(specifier.local.name);
        }
      }
    }
  }

  const isRegisteredCall = (
    call: any,
    identifiers: Set<string>,
    namespaces: Set<string>,
    properties: Set<string>,
  ) => {
    const callee = unwrapExpression(call.callee);
    if (callee.type === 'Identifier') return identifiers.has(callee.name);
    const object =
      callee.type === 'MemberExpression'
        ? unwrapExpression(callee.object)
        : undefined;
    return (
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      object?.type === 'Identifier' &&
      namespaces.has(object.name) &&
      callee.property.type === 'Identifier' &&
      properties.has(callee.property.name)
    );
  };

  type RenderBinding = 'other' | 'render' | 'renderNamespace';
  type RenderScope = {
    parent?: RenderScope;
    bindings: Map<string, RenderBinding>;
  };
  const programScope: RenderScope = { bindings: new Map() };
  for (const name of bindings) programScope.bindings.set(name, 'other');
  for (const name of renderBindings) programScope.bindings.set(name, 'render');
  for (const name of renderNamespaces) {
    programScope.bindings.set(name, 'renderNamespace');
  }
  const bindScopePattern = (scope: RenderScope, pattern: any) => {
    if (!pattern) return;
    if (pattern.type === 'Identifier')
      scope.bindings.set(pattern.name, 'other');
    else if (pattern.type === 'RestElement')
      bindScopePattern(scope, pattern.argument);
    else if (pattern.type === 'AssignmentPattern') {
      bindScopePattern(scope, pattern.left);
    } else if (pattern.type === 'ArrayPattern') {
      pattern.elements.forEach((element: any) =>
        bindScopePattern(scope, element),
      );
    } else if (pattern.type === 'ObjectPattern') {
      pattern.properties.forEach((property: any) =>
        bindScopePattern(
          scope,
          property.type === 'RestElement' ? property.argument : property.value,
        ),
      );
    }
  };
  const predeclareLexical = (scope: RenderScope, statement: any) => {
    const declaration = statement?.declaration || statement;
    if (
      declaration?.type === 'VariableDeclaration' &&
      declaration.kind !== 'var'
    ) {
      declaration.declarations.forEach((item: any) =>
        bindScopePattern(scope, item.id),
      );
    } else if (
      declaration?.type === 'FunctionDeclaration' ||
      declaration?.type === 'ClassDeclaration'
    ) {
      bindScopePattern(scope, declaration.id);
    }
  };
  const resolveRenderBinding = (
    scope: RenderScope | undefined,
    name: string,
  ): RenderBinding | undefined => {
    for (let current = scope; current; current = current.parent) {
      const binding = current.bindings.get(name);
      if (binding) return binding;
    }
    return undefined;
  };
  const isRenderCall = (call: any, scope: RenderScope) => {
    const callee = unwrapExpression(call.callee);
    if (callee.type === 'Identifier') {
      return resolveRenderBinding(scope, callee.name) === 'render';
    }
    const object =
      callee.type === 'MemberExpression'
        ? unwrapExpression(callee.object)
        : undefined;
    return (
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      object?.type === 'Identifier' &&
      resolveRenderBinding(scope, object.name) === 'renderNamespace' &&
      callee.property.type === 'Identifier' &&
      renderProperties.has(callee.property.name)
    );
  };

  let cleanups = 0;
  if (options.fixRender ?? true) {
    const visitRenderStatements = (
      current: any,
      parent: any,
      scope: RenderScope,
    ) => {
      if (!current || typeof current !== 'object') return;
      if (
        /^(ArrowFunctionExpression|Function(Expression|Declaration)|Class(Expression|Declaration)|CatchClause|SwitchStatement|TSModuleDeclaration|TSModuleBlock)$/.test(
          current.type,
        )
      ) {
        return;
      }
      if (current.type === 'BlockStatement') {
        const blockScope: RenderScope = {
          parent: scope,
          bindings: new Map(),
        };
        current.body.forEach((statement: any) =>
          predeclareLexical(blockScope, statement),
        );
        current.body.forEach((statement: any) =>
          visitRenderStatements(statement, current, blockScope),
        );
        return;
      }
      if (
        current.type === 'ForStatement' ||
        current.type === 'ForInStatement' ||
        current.type === 'ForOfStatement'
      ) {
        const loopScope: RenderScope = {
          parent: scope,
          bindings: new Map(),
        };
        const declaration = current.init || current.left;
        if (declaration?.type === 'VariableDeclaration') {
          predeclareLexical(loopScope, declaration);
        }
        for (const key of (visitorKeys as Record<string, string[]>)[
          current.type
        ] || []) {
          const value = current[key];
          if (Array.isArray(value)) {
            value.forEach(child =>
              visitRenderStatements(child, current, loopScope),
            );
          } else visitRenderStatements(value, current, loopScope);
        }
        return;
      }
      if (current.type === 'ExpressionStatement') {
        const expression = unwrapExpression(current.expression);
        if (
          expression.type === 'CallExpression' &&
          isRenderCall(expression, scope)
        ) {
          const cleanup = uniqueBinding(reservedNames, '_$cleanup');
          const isBlock =
            parent.type === 'Program' || parent.type === 'BlockStatement';
          magic.prependRight(
            current.start,
            `${isBlock ? '' : '{\n'}const ${cleanup} = `,
          );
          magic.appendRight(
            current.end,
            `\nif (${hot}) ${hot}.dispose(${cleanup});${isBlock ? '' : '\n}'}`,
          );
          cleanups++;
        }
        return;
      }
      for (const key of (visitorKeys as Record<string, string[]>)[
        current.type
      ] || []) {
        const value = current[key];
        if (Array.isArray(value)) {
          value.forEach(child => visitRenderStatements(child, current, scope));
        } else visitRenderStatements(value, current, scope);
      }
    };
    body.forEach(statement =>
      visitRenderStatements(statement, parsed.program, programScope),
    );
  }

  if (hasRefreshDirective(comments, 'reload')) {
    if (bundler === 'vite') {
      magic.append(
        `\nif (${hot}) {\n  ${hot}.accept(() => ${hot}.invalidate());\n}\n`,
      );
      return result(magic.toString());
    }
    const decline = uniqueBinding(reservedNames, '_$decline');
    insertAfterPrologue(
      `import { $$decline as ${decline} } from ${JSON.stringify(runtime)};\n`,
    );
    magic.append(
      `\nif (${hot}) {\n  ${decline}(${JSON.stringify(bundler)}, ${hot});\n}\n`,
    );
    return result(magic.toString());
  }

  const componentBinding = uniqueBinding(reservedNames, '_$component');
  const contextBinding = uniqueBinding(reservedNames, '_$context');
  const refreshBinding = uniqueBinding(reservedNames, '_$refresh');
  const registryBinding = uniqueBinding(reservedNames, '_$registry');
  const registry = uniqueBinding(reservedNames, '_$REGISTRY');

  const hoisted: Array<{ start: number; end: number }> = [];
  let registrations = 0;
  const registrationSites = new Set<number>();
  const granular =
    hasRefreshDirective(comments, 'granular') || (options.granular ?? true);
  const location = (node: any) => {
    const before = code.slice(0, node.start);
    const lines = before.split('\n');
    return createRefreshLocation(
      id,
      lines.length,
      lines[lines.length - 1].length,
    );
  };
  type TextEdit = { start: number; end: number; content: string };
  const transformedSourceEdits: TextEdit[] = [];
  const applyTextEdits = (
    start: number,
    end: number,
    edits: TextEdit[],
    excludeExact = false,
  ) => {
    const selected = edits
      .filter(
        edit =>
          edit.start >= start &&
          edit.end <= end &&
          !(excludeExact && edit.start === start && edit.end === end),
      )
      .sort((a, b) => a.start - b.start || b.end - a.end);
    let output = '';
    let cursor = start;
    for (const edit of selected) {
      if (edit.start < cursor) continue;
      output += code.slice(cursor, edit.start) + edit.content;
      cursor = edit.end;
    }
    return output + code.slice(cursor, end);
  };
  const dependenciesFromSource = (node: any, source: string) => {
    const declaration = node.type === 'FunctionDeclaration';
    const parsedSource = declaration
      ? source
      : `const __component = ${source};`;
    const dependencyParse = parseSync(id, parsedSource, {
      lang: parserLanguage(id),
      sourceType: 'module',
    });
    if (dependencyParse.errors.length) return dependenciesOf(node);
    const statement = dependencyParse.program.body[0] as any;
    const dependencyNode = declaration
      ? statement
      : unwrapExpression(statement.declarations?.[0]?.init);
    return dependencyNode
      ? dependenciesOf(dependencyNode)
      : dependenciesOf(node);
  };
  const registrationOptions = (
    node: any,
    source?: string,
    includeDependencies = true,
  ) => {
    const fields = [`location: ${JSON.stringify(location(node))}`];
    if (granular) {
      const signatureSource =
        source ?? applyTextEdits(node.start, node.end, transformedSourceEdits);
      fields.push(
        `signature: ${JSON.stringify(createRefreshSignature(signatureSource))}`,
      );
      const dependencies = includeDependencies
        ? dependenciesFromSource(node, signatureSource)
        : [];
      if (dependencies.length) {
        fields.push(`dependencies: () => ({ ${dependencies.join(', ')} })`);
      }
    }
    return `{ ${fields.join(', ')} }`;
  };

  type SyntheticComponent = {
    name: string;
    arrow: string;
    node: any;
    statement: any;
  };
  const syntheticComponents: SyntheticComponent[] = [];
  if (options.jsx ?? true) {
    const patternHasName = (pattern: any, name: string): boolean => {
      if (!pattern) return false;
      if (pattern.type === 'Identifier') return pattern.name === name;
      if (pattern.type === 'RestElement') {
        return patternHasName(pattern.argument, name);
      }
      if (pattern.type === 'AssignmentPattern') {
        return patternHasName(pattern.left, name);
      }
      if (pattern.type === 'ArrayPattern') {
        return pattern.elements.some((element: any) =>
          patternHasName(element, name),
        );
      }
      if (pattern.type === 'ObjectPattern') {
        return pattern.properties.some((property: any) =>
          patternHasName(
            property.type === 'RestElement'
              ? property.argument
              : property.value,
            name,
          ),
        );
      }
      return false;
    };
    const parentNodes = new WeakMap<object, any>();
    const collectParents = (current: any) => {
      if (!current || typeof current !== 'object') return;
      for (const key of (visitorKeys as Record<string, string[]>)[
        current.type
      ] || []) {
        const value = current[key];
        if (Array.isArray(value)) {
          value.forEach(child => {
            if (child && typeof child === 'object') {
              parentNodes.set(child, current);
            }
            collectParents(child);
          });
        } else {
          if (value && typeof value === 'object') {
            parentNodes.set(value, current);
          }
          collectParents(value);
        }
      }
    };
    collectParents(parsed.program);
    type SourceBinding = {
      kind: 'const' | 'module' | 'other';
      program: boolean;
    };
    const declarationBinding = (
      statement: any,
      name: string,
      program: boolean,
    ): SourceBinding | undefined => {
      const declaration = statement?.declaration || statement;
      if (declaration?.type === 'VariableDeclaration') {
        if (
          declaration.declarations.some((item: any) =>
            patternHasName(item.id, name),
          )
        ) {
          return {
            kind: declaration.kind === 'const' ? 'const' : 'other',
            program,
          };
        }
      } else if (
        (declaration?.type === 'FunctionDeclaration' ||
          declaration?.type === 'ClassDeclaration') &&
        declaration.id?.name === name
      ) {
        return { kind: 'other', program };
      } else if (
        declaration?.type === 'TSImportEqualsDeclaration' &&
        declaration.id?.name === name
      ) {
        return { kind: 'module', program };
      }
      return undefined;
    };
    const scopeHasVar = (scope: any, name: string) => {
      let found = false;
      const visit = (current: any) => {
        if (!current || typeof current !== 'object' || found) return;
        if (
          current !== scope &&
          /^(ArrowFunctionExpression|Function(Expression|Declaration)|Class(Expression|Declaration)|TSModuleDeclaration)$/.test(
            current.type,
          )
        ) {
          return;
        }
        if (
          current.type === 'VariableDeclaration' &&
          current.kind === 'var' &&
          current.declarations.some((item: any) =>
            patternHasName(item.id, name),
          )
        ) {
          found = true;
          return;
        }
        for (const key of (visitorKeys as Record<string, string[]>)[
          current.type
        ] || []) {
          const value = current[key];
          if (Array.isArray(value)) value.forEach(visit);
          else visit(value);
        }
      };
      visit(scope);
      return found;
    };
    const resolveSourceBinding = (
      reference: any,
      name: string,
    ): SourceBinding | undefined => {
      for (
        let current = parentNodes.get(reference);
        current;
        current = parentNodes.get(current)
      ) {
        if (
          current.type === 'BlockStatement' ||
          current.type === 'StaticBlock' ||
          current.type === 'TSModuleBlock'
        ) {
          if (
            (current.type === 'StaticBlock' ||
              current.type === 'TSModuleBlock') &&
            scopeHasVar(current, name)
          ) {
            return { kind: 'other', program: false };
          }
          for (const statement of current.body) {
            const binding = declarationBinding(statement, name, false);
            if (binding && statement.kind !== 'var') return binding;
          }
        } else if (
          current.type === 'ForStatement' ||
          current.type === 'ForInStatement' ||
          current.type === 'ForOfStatement'
        ) {
          const declaration = current.init || current.left;
          if (
            declaration?.type === 'VariableDeclaration' &&
            declaration.kind !== 'var'
          ) {
            const binding = declarationBinding(declaration, name, false);
            if (binding) return binding;
          }
        } else if (
          current.type === 'CatchClause' &&
          patternHasName(current.param, name)
        ) {
          return { kind: 'other', program: false };
        } else if (current.type === 'SwitchStatement') {
          for (const switchCase of current.cases) {
            for (const statement of switchCase.consequent) {
              const binding = declarationBinding(statement, name, false);
              if (binding && statement.kind !== 'var') return binding;
            }
          }
        } else if (
          /^(ArrowFunctionExpression|Function(Expression|Declaration))$/.test(
            current.type,
          )
        ) {
          if (
            current.id?.name === name ||
            current.params?.some((parameter: any) =>
              patternHasName(parameter, name),
            ) ||
            scopeHasVar(current, name)
          ) {
            return { kind: 'other', program: false };
          }
        } else if (
          (current.type === 'ClassExpression' ||
            current.type === 'ClassDeclaration') &&
          current.id?.name === name
        ) {
          return { kind: 'const', program: false };
        } else if (current.type === 'Program') {
          for (const statement of current.body) {
            if (statement.type === 'ImportDeclaration') {
              if (
                statement.specifiers.some(
                  (specifier: any) => specifier.local.name === name,
                )
              ) {
                return { kind: 'module', program: true };
              }
            }
            const binding = declarationBinding(statement, name, true);
            if (binding) return binding;
          }
          if (bindings.has(name)) return { kind: 'other', program: true };
        }
      }
      return undefined;
    };
    const uniqueJSXName = (base: string) => {
      let index = 1;
      let name = `${base}_${index}`;
      while (reservedNames.has(name)) name = `${base}_${++index}`;
      reservedNames.add(name);
      return name;
    };
    const leadingJSXSkip = (node: any) =>
      parsed.comments.some(
        comment =>
          /^\s*@refresh jsx-skip\s*$/.test(comment.value) &&
          comment.end <= node.start &&
          /^\s*$/.test(code.slice(comment.end, node.start)),
      );
    const directNestedJSX = (node: any) => {
      const nested: any[] = [];
      const visitNested = (current: any) => {
        if (!current || typeof current !== 'object') return;
        if (current.type === 'JSXElement' || current.type === 'JSXFragment') {
          nested.push(current);
          return;
        }
        for (const key of (visitorKeys as Record<string, string[]>)[
          current.type
        ] || []) {
          const value = current[key];
          if (Array.isArray(value)) value.forEach(visitNested);
          else visitNested(value);
        }
      };
      for (const key of (visitorKeys as Record<string, string[]>)[node.type] ||
        []) {
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visitNested);
        else visitNested(value);
      }
      return nested;
    };
    type Extraction = {
      start: number;
      end: number;
      kind: 'normal' | 'ref';
      expression: any;
    };
    type JSXTransform = {
      content: string;
      descendantEdits: TextEdit[];
    };
    const transformJSXNode = (
      node: any,
      baseName: string,
      inherited: TextEdit[],
      statement: any,
    ): JSXTransform => {
      const name = uniqueJSXName(baseName);
      const props = uniqueBinding(reservedNames, '_props');
      const extractions: Extraction[] = [];
      const mirroredExtractions: Array<{
        start: number;
        end: number;
        index: number;
      }> = [];
      const directiveVars: Array<{ name: string; expression: any }> = [];
      const directiveNames = new Set<string>();
      const seen = new Map<string, number>();
      const pushExtraction = (
        expression: any,
        kind: 'normal' | 'ref' = 'normal',
      ) => {
        if (!expression || expression.type === 'JSXEmptyExpression') {
          return undefined;
        }
        const key = `${expression.start}:${expression.end}`;
        const existing = seen.get(key);
        if (existing !== undefined) return existing;
        const index = extractions.length;
        seen.set(key, index);
        extractions.push({
          start: expression.start,
          end: expression.end,
          kind,
          expression,
        });
        return index;
      };
      const extract = (current: any) => {
        if (current.type === 'JSXElement') {
          const opening = current.openingElement;
          const openingName = opening.name;
          if (
            openingName.type === 'JSXMemberExpression' ||
            (openingName.type === 'JSXIdentifier' &&
              /^[A-Z_$]/.test(openingName.name) &&
              !resolveSourceBinding(openingName, openingName.name)?.program)
          ) {
            const index = pushExtraction(openingName);
            if (index !== undefined && current.closingElement) {
              mirroredExtractions.push({
                start: current.closingElement.name.start,
                end: current.closingElement.name.end,
                index,
              });
            }
          }
          for (const attribute of opening.attributes) {
            if (attribute.type === 'JSXSpreadAttribute') {
              pushExtraction(attribute.argument);
              continue;
            }
            const value = attribute.value;
            if (attribute.name.type === 'JSXNamespacedName') {
              if (attribute.name.namespace.name === 'use') {
                if (value?.type === 'JSXExpressionContainer') {
                  pushExtraction(value.expression);
                }
                if (!directiveNames.has(attribute.name.name.name)) {
                  directiveNames.add(attribute.name.name.name);
                  directiveVars.push({
                    name: attribute.name.name.name,
                    expression: attribute.name.name,
                  });
                }
              } else if (value?.type === 'JSXExpressionContainer') {
                pushExtraction(value.expression);
              }
            } else if (attribute.name.name === 'ref') {
              if (value?.type === 'JSXExpressionContainer') {
                pushExtraction(value.expression, 'ref');
              }
            } else if (value?.type === 'JSXExpressionContainer') {
              pushExtraction(value.expression);
            } else if (
              value?.type === 'JSXElement' ||
              value?.type === 'JSXFragment'
            ) {
              pushExtraction(value);
            }
          }
        }
        for (const child of current.children || []) {
          if (child.type === 'JSXElement' || child.type === 'JSXFragment') {
            extract(child);
          } else if (child.type === 'JSXExpressionContainer') {
            pushExtraction(child.expression);
          } else if (child.type === 'JSXSpreadChild') {
            pushExtraction(child.expression);
          }
        }
      };
      extract(node);

      const substitutions: TextEdit[] = [];
      for (let index = 0; index < extractions.length; index++) {
        const extraction = extractions[index];
        const directAttributeValue =
          parentNodes.get(extraction.expression)?.type === 'JSXAttribute';
        substitutions.push({
          start: extraction.start,
          end: extraction.end,
          content: directAttributeValue
            ? `{${props}.v${index}}`
            : `${props}.v${index}`,
        });
      }
      for (const extraction of mirroredExtractions) {
        substitutions.push({
          start: extraction.start,
          end: extraction.end,
          content: `${props}.v${extraction.index}`,
        });
      }
      const currentEdits = [...substitutions, ...inherited];
      const nestedEdits: TextEdit[] = [];
      const descendantEdits: TextEdit[] = [];
      for (const nested of directNestedJSX(node)) {
        const extractedAsValue = extractions.some(
          extraction =>
            extraction.start === nested.start && extraction.end === nested.end,
        );
        const transformed = transformJSXNode(
          nested,
          extractedAsValue ? baseName : name,
          currentEdits,
          statement,
        );
        let content = transformed.content;
        const nestedParent = parentNodes.get(nested);
        if (
          !extractedAsValue &&
          (nestedParent?.type === 'JSXElement' ||
            nestedParent?.type === 'JSXFragment')
        ) {
          content = `{${content}}`;
        }
        const nestedEdit = {
          start: nested.start,
          end: nested.end,
          content,
        };
        nestedEdits.push(nestedEdit);
        descendantEdits.push(nestedEdit, ...transformed.descendantEdits);
      }

      const attributes = extractions.map((extraction, index) => {
        let value = applyTextEdits(extraction.start, extraction.end, [
          ...inherited,
          ...descendantEdits,
        ]);
        if (extraction.kind === 'ref') {
          const identifier = unwrapExpression(extraction.expression);
          const inheritedValue = inherited.some(
            edit =>
              edit.start === extraction.start && edit.end === extraction.end,
          );
          if (identifier.type === 'Identifier' && !inheritedValue) {
            const arg = uniqueBinding(reservedNames, '_arg');
            const binding = resolveSourceBinding(identifier, identifier.name);
            const reference = identifier.name;
            const otherwise =
              binding?.kind === 'const' || binding?.kind === 'module'
                ? ''
                : ` else { ${reference} = ${arg}; }`;
            value = `${arg} => { if (typeof ${reference} === "function") { ${reference}(${arg}); }${otherwise} }`;
          }
        }
        return `v${index}={${value}}`;
      });
      const vars = directiveVars.map(directive => {
        const index = attributes.length;
        const value = applyTextEdits(
          directive.expression.start,
          directive.expression.end,
          inherited,
        );
        attributes.push(`v${index}={${value}}`);
        return `const ${directive.name} = ${props}.v${index};`;
      });
      const template = applyTextEdits(
        node.start,
        node.end,
        [...substitutions, ...nestedEdits, ...inherited],
        true,
      );
      const body = vars.length
        ? `{ ${vars.join(' ')} return /*@refresh jsx-skip*/${template}; }`
        : `/*@refresh jsx-skip*/${template}`;
      const arrow = `${props} => ${body}`;
      syntheticComponents.push({ name, arrow, node, statement });
      return {
        content: `/*@refresh jsx-skip*/<${name}${attributes.length ? ` ${attributes.join(' ')}` : ''} />`,
        descendantEdits,
      };
    };
    const descriptiveName = (ancestors: any[]) => {
      for (let index = ancestors.length - 1; index >= 0; index--) {
        const current = ancestors[index];
        if (
          (current.type === 'FunctionDeclaration' ||
            current.type === 'FunctionExpression') &&
          current.id
        ) {
          return current.id.name;
        }
        if (
          current.type === 'VariableDeclarator' &&
          current.id.type === 'Identifier'
        ) {
          return current.id.name;
        }
        if (
          current.type === 'MethodDefinition' &&
          (current.key.type === 'Identifier' ||
            current.key.type === 'PrivateIdentifier')
        ) {
          return current.key.name;
        }
        if (
          current.type === 'Property' &&
          current.method &&
          current.key.type === 'Identifier'
        ) {
          return current.key.name;
        }
      }
      return 'template';
    };
    const visitJSXRoots = (current: any, ancestors: any[], statement: any) => {
      if (!current || typeof current !== 'object') return;
      if (current.type === 'JSXElement' || current.type === 'JSXFragment') {
        if (!leadingJSXSkip(current)) {
          const description = descriptiveName(ancestors);
          const base = /^[A-Z]/.test(description)
            ? description
            : `JSX_${description}`;
          const replacement = transformJSXNode(
            current,
            base,
            [],
            statement,
          ).content;
          transformedSourceEdits.push({
            start: current.start,
            end: current.end,
            content: replacement,
          });
          magic.overwrite(current.start, current.end, replacement);
        }
        return;
      }
      for (const key of (visitorKeys as Record<string, string[]>)[
        current.type
      ] || []) {
        const value = current[key];
        if (Array.isArray(value)) {
          value.forEach(child =>
            visitJSXRoots(child, [...ancestors, current], statement),
          );
        } else visitJSXRoots(value, [...ancestors, current], statement);
      }
    };
    body.forEach(statement =>
      visitJSXRoots(statement, [parsed.program], statement),
    );
    registrations += syntheticComponents.length;
  }
  const wrapFunction = (
    node: any,
    statement: any,
    exportKind?: 'named' | 'default',
    overloaded = false,
  ) => {
    const name = node.id?.name;
    if (!(name && isRefreshComponent(name, node))) return;
    if (overloaded) return;
    const prefix = `var ${name} = ${componentBinding}(${registry}, ${JSON.stringify(name)}, `;
    if (statement.start === node.start) {
      magic.prependRight(node.start, prefix);
    } else {
      magic.overwrite(statement.start, node.start, prefix);
    }
    magic.appendLeft(node.end, `, ${registrationOptions(node)});\n`);
    if (exportKind === 'named') {
      magic.appendRight(statement.end, `export { ${name} };`);
    } else if (exportKind === 'default') {
      magic.appendRight(statement.end, `export default ${name};`);
    }
    hoisted.push({ start: statement.start, end: statement.end });
    registrationSites.add(insertionPoint);
    registrations++;
  };

  const overloadSignatureName = (
    statement: any,
    exportKind?: 'named' | 'default',
  ): string | undefined => {
    let declaration = statement;
    if (exportKind === 'named') {
      if (statement.type !== 'ExportNamedDeclaration') return undefined;
      declaration = statement.declaration;
    } else if (exportKind === 'default') {
      if (statement.type !== 'ExportDefaultDeclaration') return undefined;
      declaration = statement.declaration;
    } else if (
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration'
    ) {
      return undefined;
    }
    if (declaration?.type === 'TSDeclareFunction' && !declaration.declare) {
      return declaration.id?.name;
    }
    return undefined;
  };

  const hasOverloadSignatures = (
    statementIndex: number,
    name: string | undefined,
    exportKind?: 'named' | 'default',
  ): boolean => {
    if (!(name && statementIndex > 0)) return false;
    return overloadSignatureName(body[statementIndex - 1], exportKind) === name;
  };

  const visitVariableDeclaration = (declaration: any, statement: any) => {
    for (const declarator of declaration.declarations) {
      if (declarator.id?.type !== 'Identifier' || !declarator.init) continue;
      const name = declarator.id.name;
      const init = declarator.init;
      const unwrapped = unwrapExpression(init);
      if (
        (unwrapped.type === 'ArrowFunctionExpression' ||
          unwrapped.type === 'FunctionExpression') &&
        isRefreshComponent(name, unwrapped)
      ) {
        magic.appendLeft(
          init.start,
          `${componentBinding}(${registry}, ${JSON.stringify(name)}, `,
        );
        magic.appendRight(init.end, `, ${registrationOptions(unwrapped)})`);
        registrationSites.add(statement.start);
        registrations++;
        continue;
      }
      if (
        unwrapped.type === 'CallExpression' &&
        isRegisteredCall(
          unwrapped,
          createContextBindings,
          createContextNamespaces,
          contextProperties,
        )
      ) {
        magic.appendLeft(
          init.start,
          `${contextBinding}(${registry}, ${JSON.stringify(name)}, `,
        );
        magic.appendRight(init.end, ')');
        registrationSites.add(statement.start);
        registrations++;
      }
    }
  };

  for (let statementIndex = 0; statementIndex < body.length; statementIndex++) {
    const statement = body[statementIndex];
    if (statement.type === 'FunctionDeclaration') {
      wrapFunction(
        statement,
        statement,
        undefined,
        hasOverloadSignatures(statementIndex, statement.id?.name),
      );
    } else if (statement.type === 'VariableDeclaration') {
      visitVariableDeclaration(statement, statement);
    } else if (
      statement.type === 'ExportNamedDeclaration' &&
      statement.declaration
    ) {
      if (statement.declaration.type === 'FunctionDeclaration') {
        wrapFunction(
          statement.declaration,
          statement,
          'named',
          hasOverloadSignatures(
            statementIndex,
            statement.declaration.id?.name,
            'named',
          ),
        );
      } else if (statement.declaration.type === 'VariableDeclaration') {
        visitVariableDeclaration(statement.declaration, statement);
      }
    } else if (
      statement.type === 'ExportDefaultDeclaration' &&
      statement.declaration?.type === 'FunctionDeclaration'
    ) {
      wrapFunction(
        statement.declaration,
        statement,
        'default',
        hasOverloadSignatures(
          statementIndex,
          statement.declaration.id?.name,
          'default',
        ),
      );
    }
  }

  if (registrations) {
    const statementInsertions = new Map<number, string[]>();
    for (const synthetic of syntheticComponents) {
      let site = synthetic.statement.start;
      const statementIndex = body.indexOf(synthetic.statement);
      const declaration = synthetic.statement.declaration;
      const exportKind =
        synthetic.statement.type === 'ExportNamedDeclaration'
          ? 'named'
          : synthetic.statement.type === 'ExportDefaultDeclaration'
            ? 'default'
            : undefined;
      const functionDeclaration = declaration || synthetic.statement;
      const overloadName =
        functionDeclaration?.type === 'FunctionDeclaration'
          ? functionDeclaration.id?.name
          : undefined;
      if (
        overloadName &&
        hasOverloadSignatures(statementIndex, overloadName, exportKind)
      ) {
        let overloadIndex = statementIndex - 1;
        while (
          overloadIndex > 0 &&
          overloadSignatureName(body[overloadIndex - 1], exportKind) ===
            overloadName
        ) {
          overloadIndex--;
        }
        site = body[overloadIndex].start;
      }
      const lines = statementInsertions.get(site) || [];
      lines.push(
        `const ${synthetic.name} = ${componentBinding}(${registry}, ${JSON.stringify(synthetic.name)}, ${synthetic.arrow}, ${registrationOptions(synthetic.node, synthetic.arrow, false)});`,
      );
      statementInsertions.set(site, lines);
      registrationSites.add(site);
    }
    const firstRegistrationSite = Math.min(...registrationSites);
    const registryDeclaration = `const ${registry} = ${registryBinding}();`;
    const registryInPrologue = firstRegistrationSite === insertionPoint;
    if (!registryInPrologue) {
      const lines = statementInsertions.get(firstRegistrationSite) || [];
      lines.unshift(registryDeclaration);
      statementInsertions.set(firstRegistrationSite, lines);
    }
    for (const [site, lines] of statementInsertions) {
      const lineStart = code.lastIndexOf('\n', site - 1) + 1;
      const leading = code.slice(lineStart, site);
      const indentation = /^\s*$/.test(leading) ? leading : '';
      magic.prependRight(
        site,
        `${lines.join(`\n${indentation}`)}\n${indentation}`,
      );
    }
    let hoistDestination = insertionPoint;
    for (const statement of hoisted) {
      if (statement.start === hoistDestination) {
        hoistDestination = statement.end;
      } else {
        magic.move(statement.start, statement.end, hoistDestination);
      }
    }
    const importLines = [
      'import {',
      `  $$component as ${componentBinding},`,
      `  $$context as ${contextBinding},`,
      `  $$refresh as ${refreshBinding},`,
      `  $$registry as ${registryBinding},`,
      `} from ${JSON.stringify(runtime)};`,
      ...(registryInPrologue ? [registryDeclaration] : []),
      '',
    ];
    insertAfterPrologue(importLines.join('\n'));
    magic.append(
      [
        '',
        `if (${hot}) {`,
        ...(bundler === 'vite' ? [`  ${hot}.accept();`] : []),
        `  ${refreshBinding}(${JSON.stringify(bundler)}, ${hot}, ${registry});`,
        '}',
        '',
      ].join('\n'),
    );
  } else if (!cleanups) return result();
  return result(magic.toString());
}
