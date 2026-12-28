# Preserve Script ownership in Host Manifests

An Atom Script can handle messages sent to many Entities. Giving its `me` the receiving Entity’s Components would make the editor suggest expressions that fail at runtime. For [#115](https://github.com/odogono/odgn-ecs/issues/115), preserve the distinction between the [Owner and Receiver](../../GLOSSARY.md#scripts-and-the-engine) in both optional NorthTalk adapters.

An Atom Script reads an inherited Component with `the position of the target` in a Handler for an Entity message. The Host supplies the message declarations that let [NorthTalk infer the target](https://github.com/odogono/odgn-talk/issues/1644). In an Entity Script, `the position of me` reads the Script owner’s Component.

## Named Elements and misspellings

The adapter can resolve a name through an Entity’s Elements. NorthTalk therefore suppresses unknown-property advice when a kind declares Elements. Preserve that lookup by default. Offer an explicit strict mode that omits Elements from the manifest so authors can catch misspelt Component names. It can flag legitimate Element lookups. Neither mode changes how Scripts run.
