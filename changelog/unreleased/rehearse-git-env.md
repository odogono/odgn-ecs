---
type: fix
scope: repo
---

The Elixir release rehearsal clears git's environment variables first, so when a git hook runs it, the release tag goes on its throwaway mirror rather than this repository.
