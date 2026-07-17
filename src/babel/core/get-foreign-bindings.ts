import type * as babel from '@babel/core';
import * as t from '@babel/types';
import { isPathValid } from './unwrap';

const RUNTIME_TYPESCRIPT_NODES = new Set([
  'TSEnumDeclaration',
  'TSEnumBody',
  'TSEnumMember',
  'TSParameterProperty',
]);

function isForeignBinding(
  source: babel.NodePath,
  current: babel.NodePath,
  name: string,
): boolean {
  if (
    name === 'arguments' &&
    (current.isFunctionDeclaration() || current.isFunctionExpression())
  ) {
    return false;
  }
  if (source === current) {
    return true;
  }
  if (current.scope.hasOwnBinding(name)) {
    return false;
  }
  if (current.parentPath) {
    return isForeignBinding(source, current.parentPath, name);
  }
  return true;
}

function isInTypescript(path: babel.NodePath): boolean {
  let parent = path.parentPath;
  while (parent) {
    if (
      t.isTypeScript(parent.node) &&
      !t.isExpression(parent.node) &&
      !RUNTIME_TYPESCRIPT_NODES.has(parent.node.type)
    ) {
      return true;
    }
    parent = parent.parentPath;
  }
  return false;
}

export function getForeignBindings(path: babel.NodePath): t.Identifier[] {
  const identifiers = new Set<string>();
  const runtimeBindings = new Map<object, Set<string>>();
  const enumMemberBindings = new WeakMap<object, Set<string>>();
  path.traverse({
    TSEnumDeclaration(p) {
      let bindings = runtimeBindings.get(p.scope);
      if (!bindings) {
        bindings = new Set();
        runtimeBindings.set(p.scope, bindings);
      }
      bindings.add(p.node.id.name);
      enumMemberBindings.set(
        p.node,
        new Set(
          p.node.members.flatMap(member =>
            t.isIdentifier(member.id)
              ? [member.id.name]
              : t.isStringLiteral(member.id)
                ? [member.id.value]
                : [],
          ),
        ),
      );
    },
  });
  const hasRuntimeBinding = (current: babel.NodePath, name: string) => {
    for (let parent: babel.NodePath | null = current; parent; ) {
      if (
        parent.isTSEnumDeclaration() &&
        enumMemberBindings.get(parent.node)?.has(name)
      ) {
        return true;
      }
      parent = parent.parentPath;
    }
    for (let scope = current.scope; scope; scope = scope.parent) {
      if (runtimeBindings.get(scope)?.has(name)) {
        return true;
      }
    }
    return false;
  };
  path.traverse({
    ReferencedIdentifier(p) {
      // Check identifiers that aren't in a TS expression
      if (
        !(isInTypescript(p) || hasRuntimeBinding(p, p.node.name)) &&
        isForeignBinding(path, p, p.node.name)
      ) {
        if (
          isPathValid(p, t.isIdentifier) ||
          isPathValid(p.parentPath, t.isJSXMemberExpression)
        ) {
          identifiers.add(p.node.name);
        }
      }
    },
  });
  const collected = [];
  for (const identifier of identifiers) {
    collected.push(t.identifier(identifier));
  }
  return collected;
}
