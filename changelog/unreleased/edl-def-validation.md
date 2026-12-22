---
type: fix
scope: edl
breaking: true
---

Refuse unrecognised tokens and repeated declarations in EDL `def` blocks in both TypeScript and Elixir. Unrecognised tokens on a `def` column line — including a second column on the same line, misspelt flags, or `default` with no value — now fail parsing with `syntax` at the first unrecognised token instead of being silently ignored. Repeating a `def` name across composed files now fails Composition with `duplicate_definition` (even when identical), pointing to the later block with the earlier block as a related location. `json` columns also now accept flags (`null`, `not null`, `is_unique`) before `default` (including object and array defaults), and TypeScript's SQL default generator (`cdef-to-sql`) now serializes non-`Date` object defaults as JSON and escapes single quotes (`''`) in string and JSON defaults.

Migration note:

- **Multiple columns on one line:** put each column on its own line (single-column blocks such as `def p { x: int }` remain valid):

  ```edl
  # Before (previously dropped `y`)
  def p { x: int y: int }

  # After
  def p {
    x: int
    y: int
  }
  ```

- **Inline `#` comments on the closing line:** `#` comments run to the end of the line, so a `}` after `#` on the same line is now part of the comment rather than the block terminator; put `}` on the next line:

  ```edl
  # Before (previously ended the comment at `}`)
  def p { x: int # c }

  # After
  def p {
    x: int # c
  }
  ```

- **Misspelt or empty column flags:** fix flag spellings (`null`, `not null`, `is_unique`, `default <value>`) and ensure `default` is followed by a value:

  ```edl
  # Before (previously ignored misspelt flags)
  def p {
    x: int not nul defualt 3
  }

  # After
  def p {
    x: int not null default 3
  }
  ```

- **Repeated `def` blocks:** declare each Component Definition once across the entry file and its includes, merging columns into a single `def` block (including the same file more than once via `include` remains valid because each file is read once).
