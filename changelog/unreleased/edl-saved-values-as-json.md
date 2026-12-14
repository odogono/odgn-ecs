---
type: fix
scope: edl
---
A Migration compares the value EDL last saved for a component with the World's as JSON values, not text. A World built in one language and migrated in the other no longer keeps a component whose float holds a whole number as if play had changed it: TypeScript saves `2`, Elixir `2.0`.
