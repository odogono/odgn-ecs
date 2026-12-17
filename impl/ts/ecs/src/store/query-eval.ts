import type { StoreCondition } from './backend';
import type { Column } from './component';

export const asciiLower = (s: string): string =>
  s.replaceAll(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
};

export const colEqual = (col: Column, a: unknown, b: unknown): boolean => {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (na === null || nb === null) {
    return na === nb;
  }
  if (col.type === 'json' || col.type === 'array') {
    return canonicalJson(na) === canonicalJson(nb);
  }
  if (col.caseInsensitive && typeof na === 'string' && typeof nb === 'string') {
    return asciiLower(na) === asciiLower(nb);
  }
  return na === nb;
};

export const compareCodePoints = (a: string, b: string): number => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) {
      return ca < cb ? -1 : 1;
    }
    i += ca > 0xff_ff ? 2 : 1;
    j += cb > 0xff_ff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
};

export const compareValues = (col: Column, a: unknown, b: unknown): number => {
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }
  if (typeof a === 'string' && typeof b === 'string') {
    const sa = col.caseInsensitive ? asciiLower(a) : a;
    const sb = col.caseInsensitive ? asciiLower(b) : b;
    return compareCodePoints(sa, sb);
  }
  return compareCodePoints(canonicalJson(a), canonicalJson(b));
};

export const compareOrderValues = (
  col: Column,
  dir: 'asc' | 'desc',
  a: unknown,
  b: unknown
): number => {
  const va = a ?? null;
  const vb = b ?? null;
  if (va === null && vb === null) {
    return 0;
  }
  if (va === null) {
    return dir === 'asc' ? -1 : 1;
  }
  if (vb === null) {
    return dir === 'asc' ? 1 : -1;
  }
  const cmp = compareValues(col, va, vb);
  return dir === 'asc' ? cmp : -cmp;
};

export const matchesCondition = (
  cond: StoreCondition,
  raw: unknown
): boolean => {
  const actual = raw === undefined ? null : raw;
  const target = cond.value === undefined ? null : cond.value;
  switch (cond.op) {
    case '==':
      return colEqual(cond.column, actual, target);
    case '!=':
      return !colEqual(cond.column, actual, target);
    case '<':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) < 0
      );
    case '<=':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) <= 0
      );
    case '>':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) > 0
      );
    case '>=':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) >= 0
      );
    case 'in': {
      if (actual === null) {
        return false;
      }
      const list = target as readonly unknown[];
      return list.some(
        item => item !== null && colEqual(cond.column, actual, item)
      );
    }
  }
};
