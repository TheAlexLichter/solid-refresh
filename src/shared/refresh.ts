import { relative } from 'node:path';
import { xxHash32 } from './xxhash32';

export type RefreshDirective = 'skip' | 'reload' | 'granular';

interface FunctionShape {
  async?: boolean;
  generator?: boolean;
  params?: readonly unknown[];
}

export function hasRefreshDirective(
  comments: Iterable<string>,
  directive: RefreshDirective,
): boolean {
  const pattern = new RegExp(`^\\s*@refresh\\s+${directive}\\s*$`);
  for (const comment of comments) {
    if (pattern.test(comment)) return true;
  }
  return false;
}

export function isComponentishName(name: string): boolean {
  return name[0] >= 'A' && name[0] <= 'Z';
}

export function isRefreshComponent(name: string, node: FunctionShape): boolean {
  return (
    isComponentishName(name) &&
    !node.async &&
    !node.generator &&
    (node.params?.length ?? 0) < 2
  );
}

export function createRefreshSignature(source: string): string {
  return xxHash32(source).toString(16);
}

export function createRefreshLocation(
  filename: string,
  line: number,
  column: number,
): string {
  const file = relative(process.cwd(), filename).replaceAll('\\', '/');
  return `${file}:${line}:${column}`;
}
