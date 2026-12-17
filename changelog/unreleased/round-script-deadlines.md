---
type: fix
scope: engine
---

Report a Script's fractional deadline, such as after `wait 0.5 ms`, as the next whole millisecond of World time, so a Host that advances to `nextDeadline()` / `next_deadline/1` resumes the Script there instead of being handed the same millisecond again.
