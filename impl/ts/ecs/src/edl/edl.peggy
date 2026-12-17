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
ComponentDef
  = 'def' __ id:Identifier _ '{' _ body:ComponentBody? _ '}' {
      const tableName = body?.tableName;
      const columns = body?.columns ?? [];
      return { type: 'component', id, tableName, columns } as EDLComponentDef;
    }

ComponentBody
  = lines:(ComponentLine _)* {
      const columns: EDLComponentColumn[] = [];
      let tableName: string | undefined;
      for (const [line] of lines) {
        if ((line as any).kind === 'table') tableName = (line as any).name;
        else if ((line as any).kind === 'column') columns.push((line as any).col);
      }
      return { tableName, columns };
    }

ComponentLine
  = ColumnLine

ColumnLine
  // Special-case JSON default to correctly capture braces without RestOfLine
  = name:Identifier _ ':' _ type:'json' _ 'default' _ j:(Object / Array) {
      const col: EDLComponentColumn = { name, type: 'json' };
      col.default = j;
      return { kind: 'column', col };
    }
  / name:Identifier _ ':' _ type:Identifier rest:RestOfLine {
      // Parse flags in the remainder of the line
      const restStr = rest?.trim?.() ?? '';
      // Strip inline comments while respecting quoted strings
      let tail = restStr;
      {
        let inQuotes = false;
        for (let i = 0; i < restStr.length; i++) {
          const ch = restStr[i];
          if (ch === '"' && restStr[i - 1] !== '\\') inQuotes = !inQuotes;
          if (ch === '#' && !inQuotes) { tail = restStr.slice(0, i).trim(); break; }
        }
      }
      const col: EDLComponentColumn = { name, type };
      if (tail.length) {
        const tokens = tail.split(/\s+/);
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === 'not' && tokens[i + 1] === 'null') { col.optional = false; i++; continue; }
          if (tok === 'null') { continue; }
          if (tok === 'is_unique') { col.isUnique = true; continue; }
          if (tok === 'default') {
            const value = tokens.slice(i + 1).join(' ').trim();
            if (value.length > 0) {
              if (type === 'json') {
                try {
                  col.default = JSON.parse(value);
                } catch {
                  // If it is not valid JSON, preserve raw string
                  col.default = value;
                }
              } else {
                col.default = value;
              }
            }
            break;
          }
        }
      }
      return { kind: 'column', col };
    }

RestOfLine
  = s:$([^\n\r}]*) { return s; }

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
