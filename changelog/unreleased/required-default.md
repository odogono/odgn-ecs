---
type: fix
scope: store
---

Fill nulls with the default when a redefinition makes a property required and changes uniqueness or case sensitivity. Return `incompatible_change` if the filled values clash, even when the property was already unique.
