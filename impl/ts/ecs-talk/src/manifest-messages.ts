import {
  dec,
  encodeValue,
  grammar,
  kindNames,
  quantity,
  shape,
  units,
  validMessageSelector,
  type Shape
} from '@northtalk/ts/lean';

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown): x is string =>
  typeof x === 'string' && x.isWellFormed();
const keys = (data: Record<string, unknown>, allowed: string[]) =>
  Object.keys(data).every(k => allowed.includes(k));
const kind = (x: unknown): x is 'entity' | 'atom' =>
  x === 'entity' || x === 'atom';

const invalid = (): never => {
  throw new Error('Invalid message Shape');
};

/** Decode the portable subset of NorthTalk Manifest Shapes, preserving field order. */
const argument = (data: unknown): Shape => {
  if (data === 'value' || data === 'any') {
    return shape[data];
  }
  if (text(data) && kindNames.has(data)) {
    return { k: 'kind', kind: data };
  }
  if (!record(data)) {
    return invalid();
  }
  if (
    Array.isArray(data.map) &&
    keys(data, ['map', 'open']) &&
    (data.open === undefined || typeof data.open === 'boolean')
  ) {
    const seen = new Set<string>();
    const fields = data.map.map(f => {
      if (
        !record(f) ||
        !keys(f, ['key', 'shape', 'optional']) ||
        !text(f.key) ||
        seen.has(f.key) ||
        (f.optional !== undefined && typeof f.optional !== 'boolean')
      ) {
        return invalid();
      }
      seen.add(f.key);
      return {
        key: f.key,
        optional: f.optional === true,
        shape: argument(f.shape)
      };
    });
    return { fields, k: 'map', open: data.open === true };
  }
  if (Object.keys(data).length !== 1) {
    return invalid();
  }
  if (kind(data.object)) {
    return { k: 'object', kind: data.object };
  }
  if ('optional' in data) {
    return shape.optional(argument(data.optional));
  }
  if ('list' in data) {
    return shape.listOf(argument(data.list));
  }
  if (Array.isArray(data.oneOf) && data.oneOf.length) {
    return shape.oneOf(...data.oneOf.map(argument));
  }
  if (text(data.quantity) && units.some(u => u.name === data.quantity)) {
    return shape.quantityOf(data.quantity);
  }
  if (text(data.unitKind) && units.some(u => u.kind === data.unitKind)) {
    return shape.quantityKind(data.unitKind);
  }
  if (Number.isSafeInteger(data.literal)) {
    return shape.literal(dec(String(data.literal)));
  }
  if (record(data.literal) && Object.keys(data.literal).length === 1) {
    const { $dec, $quantity } = data.literal;
    const v = text($dec)
      ? dec($dec)
      : Array.isArray($quantity) &&
          $quantity.length === 2 &&
          text($quantity[0]) &&
          units.some(u => u.name === $quantity[1])
        ? quantity(dec($quantity[0]), $quantity[1])
        : invalid();
    if (encodeValue(v) !== JSON.stringify(data.literal)) {
      return invalid();
    }
    return shape.literal(v);
  }
  if (text(data.literal)) {
    return shape.literal(data.literal);
  }
  if (typeof data.literal === 'boolean') {
    return shape.literal(data.literal);
  }
  return invalid();
};

export const parseMessages = (
  input: unknown,
  report: (message: string) => void
) => {
  const messages: {
    args: Shape[];
    description?: string;
    examples: string[];
    name: string;
    receivers: ('atom' | 'entity')[];
  }[] = [];
  if (!Array.isArray(input)) {
    report('Expected a list of messages');
    return messages;
  }
  const seen = new Set<string>();
  for (const [index, m] of input.entries()) {
    if (
      !record(m) ||
      !text(m.name) ||
      !keys(m, ['name', 'args', 'receivers', 'description', 'examples'])
    ) {
      report(`Invalid message at index ${index}`);
      continue;
    }
    const { args = [], description, examples = [], name, receivers = [] } = m;
    if (seen.has(name)) {
      report(`Duplicate selector '${name}'`);
    }
    seen.add(name);
    if (
      !Array.isArray(args) ||
      !validMessageSelector(name, args.length) ||
      (!name.includes(':') &&
        (!/^[A-Z_a-z]\w*$/.test(name) ||
          name === '_' ||
          name === 'all' ||
          grammar.reserved.includes(name)))
    ) {
      report(`Invalid selector or arguments for '${name}'`);
      continue;
    }
    if (
      !Array.isArray(receivers) ||
      !receivers.every(kind) ||
      new Set(receivers).size !== receivers.length
    ) {
      report(`Invalid receiver kinds for '${name}'`);
      continue;
    }
    if (
      (description !== undefined && !text(description)) ||
      !Array.isArray(examples) ||
      !examples.every(text)
    ) {
      report(`Invalid documentation for '${name}'`);
      continue;
    }
    try {
      messages.push({
        args: args.map(argument),
        description,
        examples,
        name,
        receivers
      });
    } catch {
      report(`Invalid argument Shape for '${name}'`);
    }
  }
  return messages;
};
