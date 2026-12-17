---
type: fix
scope: repo
---

Stop the packer and the release rehearsal from deleting their output directory: they now refuse, before changing anything, a directory holding anything but an earlier run's artifacts for this version, the checkout or a folder around it, and replace only those artifacts on a rerun.
