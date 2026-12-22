import type { CDef } from '../types';
import { prepareComponent } from './defaults';
import type { InferComponentType } from './types';

export const createComponent = <T extends CDef>(
  def: T,
  data: Partial<InferComponentType<T>> = {}
): InferComponentType<T> =>
  prepareComponent(
    def,
    data as Record<string, unknown>
  ) as InferComponentType<T>;
