/** Shared by the core and its optional adapters. Outside the Host API. */
export { identity } from './identity';

export type Page = { limit?: number; offset?: number };

export const page = ({ limit = 100, offset = 0 }: Page) => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    !Number.isSafeInteger(offset + limit)
  ) {
    throw new TypeError('Invalid inspection offset or limit');
  }
  return { limit, offset };
};
