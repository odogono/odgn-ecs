{
  // Capture occurrences before collapsing them into the public parse maps.
  const at = (pos) => options.locate?.(pos);
  const node = (type, name, bases, blocks, was?) => {
    const result = {
      type, id: name?.value,
      ...(bases && { extends: bases.map(b => b.value) }),
      ...(was !== undefined && { was }),
      components: Object.fromEntries((blocks ?? []).map(b =>
        [b.name, Object.fromEntries(b.properties.map(p => [p.name, p.value]))]))
    };
    if (options.locate) {
      result.meta = { location: name?.location ?? at(location().start),
        bases: (bases ?? []).map(b => b.location), blocks: blocks ?? [] };
    }
    return result as EDLDefinition;
  };
  const buildColumn = (
    name: string,
    type: string,
    flags: { isUnique?: boolean; optional?: boolean }[],
    def: { value: unknown } | null
  ): EDLComponentColumn => {
    const col: EDLComponentColumn = { name, type };
    for (const flag of flags) {
      if (flag.optional === false) col.optional = false;
      if (flag.isUnique) col.isUnique = true;
    }
    if (def) col.default = def.value;
    return col;
  };
}

Start
  = _ defs:(Definition _)* { return defs.map(d => d[0]); }

Definition
  = IncludeDef / AtomDef / EntityDef / OverrideDef / ComponentDef

Name
  = value:IdentifierOrString { return { value, location: at(location().start) }; }

AtomDef
  = 'atom' __ id:Name _ bases:Bases? '{' _ comps:Components? _ '}' {
      return node('atom', id, bases, comps);
    }

IncludeDef
  = 'include' __ path:String {
      return { type: 'include', path, ...(options.locate && {location: at(location().start)}) } as { type: 'include'; path: string };
    }

EntityDef
  = 'entity' __ id:Name was:WasName? _ bases:Bases? '{' _ comps:Components? _ '}' {
      return node('entity', id, bases, comps, was ?? undefined);
    }
  / 'entity' _ '{' _ comps2:Components? _ '}' {
      return node('entity', null, null, comps2);
    }

OverrideDef
  = 'override' __ id:Name _ '{' _ comps:Components? _ '}' {
      return node('override', id, null, comps);
    }

Bases
  = ':' _ bases:ExtendsList _ { return bases; }

// `entity garden_door was shed_door`: the name it had before a rename
WasName
  = __ 'was' __ old:IdentifierOrString { return old; }

// Component definition grammar
DefName
  = value:Identifier { return { value, location: at(location().start) }; }

ComponentDef
  = 'def' __ id:DefName _ '{' _ columns:(ColumnLine _)* '}' {
      return {
        type: 'component',
        id: id.value,
        columns: columns.map(c => c[0]),
        ...(options.locate && { location: id.location })
      } as EDLComponentDef;
    }

ColumnLine
  = name:Identifier _ ':' _ 'json' !IdentChar
    flags:(HWS1 f:ColumnFlag { return f; })*
    def:(HWS1 d:JsonColumnDefault { return d; })?
    ColumnLineEnd {
      return buildColumn(name, 'json', flags, def);
    }
  / name:Identifier _ ':' _ !('json' !IdentChar) type:Identifier
    flags:(HWS1 f:ColumnFlag { return f; })*
    def:(HWS1 d:ColumnDefault { return d; })?
    ColumnLineEnd {
      return buildColumn(name, type, flags, def);
    }

ColumnFlag
  = 'not' FlagEnd HWS1 'null' FlagEnd { return { optional: false }; }
  / 'null' FlagEnd { return {}; }
  / 'is_unique' FlagEnd { return { isUnique: true }; }

ColumnDefault
  = 'default' FlagEnd HWS1 value:DefaultTail { return { value }; }

JsonColumnDefault
  = 'default' FlagEnd HWS1 value:(
      Object
      / Array
      / !'{' !'[' raw:DefaultTail {
          try {
            return JSON.parse(raw);
          } catch {
            return raw;
          }
        }
    ) { return { value }; }

DefaultTail
  = !(HWS / '#' / LineBreak / '}') raw:DefaultChars {
      return raw.replace(/[ \t]+$/, '');
    }

DefaultChars
  = $( ( '"' ('\\' [^\r\n] / [^"\\\r\n])* '"' / [^"#\r\n}] )+ )

ColumnLineEnd
  = HWS* Comment? (LineBreak / &'}')

FlagEnd
  = ![^ \t\r\n#}]

IdentChar
  = [A-Za-z0-9_]

HWS
  = [ \t]

HWS1
  = [ \t]+

LineBreak
  = '\r\n' / '\n'

ExtendsList
  = head:Name tail:(_ Name)* { return [head, ...tail.map(t => t[1])]; }

Components
  = list:(Component _)+ { return list.map(e => e[0]); }

Component
  = name:Identifier _ '{' _ props:(Property _)* '}' {
      return { name, location: at(location().start), properties: props.map(p => p[0]) };
    }

Property
  = name:Identifier _ ':' _ value:Value {
      return { name, value, location: at(location().start) };
    }

IdentifierOrString
  = s:String { return s; }
  / i:Identifier { return i; }

Identifier
  = $([A-Za-z_][A-Za-z0-9_]*)

String
  = '"' chars:DoubleChar* '"' { return chars.join(''); }
  / "'" chars2:SingleChar* "'" { return chars2.join(''); }

DoubleChar
  = '\\"' { return '"'; }
  / '\\n' { return '\n'; }
  / '\\r' { return '\r'; }
  / '\\t' { return '\t'; }
  / '\\\\' { return '\\'; }
  / $([^"\\])

SingleChar
  = "\\'" { return "'"; }
  / '\\n' { return '\n'; }
  / '\\r' { return '\r'; }
  / '\\t' { return '\t'; }
  / '\\\\' { return '\\'; }
  / $([^'\\])

Value
  = obj:Object { return obj; }
  / ref:Reference { return ref; }
  / arr:Array { return arr; }
  / s:String { return s; }
  / 'true' { return true; }
  / 'false' { return false; }
  / 'null' { return null; }
  / n:Float { return parseFloat(n); }
  / n:Int { return parseInt(n, 10); }

Int = $('-'? [0-9]+)
Float = $('-'? [0-9]+ '.' [0-9]+)

// A bare `$name` path; a quoted "$name" is a String, never a Reference
Reference
  = '$' head:Identifier tail:('.' (Identifier / Int))* {
      return new EDLReference('$' + head + tail.map(t => '.' + t[1]).join(''), at(location().start));
    }

// Commas between elements are optional, as between component properties
Array
  = '[' _ first:Value tail:(_ ','? _ Value)* _ (',' _)? ']' {
      return [first, ...tail.map(t => t[3])];
    }
  / '[' _ ']' { return []; }

// JSON-like object literal for property values; commas between pairs are
// optional, as between component properties
Object
  = '{' _ head:Pair tail:(_ ','? _ Pair)* _ (',' _)? '}' {
      const out: Record<string, unknown> = Object.create(null);
      out[head[0]] = head[1];
      for (const t of tail) {
        const [k, v] = t[3];
        out[k] = v;
      }
      return out;
    }
  / '{' _ '}' { return {}; }

Pair
  = key:(String / Identifier) _ ':' _ value:Value {
      return [key, value] as [string, unknown];
    }

_ "whitespace"
  = ( [ \t\r\n]+ / Comment )*

__ "space"
  = ( [ \t]+ / Comment )+

Comment
  = '#' [^\n]*
