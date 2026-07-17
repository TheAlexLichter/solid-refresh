import * as babel from '@babel/core';
import solid from 'babel-preset-solid';
import { expect } from 'vitest';
import plugin from '../src/babel';
import { transformSolidRefresh } from '../src/oxc';
import type { RuntimeType } from '../src/shared/types';

const REFRESH_HELPERS = [
  'component',
  'context',
  'refresh',
  'registry',
  'decline',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function helperCallCount(code: string, helper: string): number {
  const imported = code.match(
    new RegExp(`\\$\\$${helper}\\s+as\\s+([A-Za-z_$][\\w$]*)`),
  )?.[1];
  if (!imported) {
    return 0;
  }
  return (code.match(new RegExp(`${escapeRegExp(imported)}\\s*\\(`, 'g')) || [])
    .length;
}

function runtimeProtocol(code: string) {
  return {
    helpers: Object.fromEntries(
      REFRESH_HELPERS.map(helper => [helper, helperCallCount(code, helper)]),
    ),
    accepts: code.match(/\.accept\s*\(/g)?.length || 0,
    declines: code.match(/\.decline\s*\(/g)?.length || 0,
    disposals: code.match(/\.dispose\s*\(/g)?.length || 0,
    invalidations: code.match(/\.invalidate\s*\(/g)?.length || 0,
  };
}

export async function transform(
  code: string,
  bundler: RuntimeType,
  mode: 'server' | 'client',
  hydratable: boolean,
) {
  const filename = 'example.jsx';
  const result = await babel.transformAsync(code, {
    plugins: [[plugin, { bundler }]],
    presets: [
      [solid, { generate: mode === 'server' ? 'ssr' : 'dom', hydratable }],
    ],
    parserOpts: {
      plugins: ['jsx', 'typescript'],
    },
    filename,
  });

  const oxcRefresh = transformSolidRefresh(code, filename, { bundler });
  const oxcResult = await babel.transformAsync(oxcRefresh.code, {
    presets: [
      [solid, { generate: mode === 'server' ? 'ssr' : 'dom', hydratable }],
    ],
    parserOpts: {
      plugins: ['jsx', 'typescript'],
    },
    filename,
  });

  if (oxcResult?.code) {
    expect(runtimeProtocol(oxcResult.code)).toEqual(
      runtimeProtocol(result?.code || ''),
    );
    expect(oxcResult.code).toMatchSnapshot('OXC transform');
  } else {
    throw new Error('Missing OXC code');
  }

  if (result?.code) {
    return result.code;
  }
  throw new Error('Missing code');
}
