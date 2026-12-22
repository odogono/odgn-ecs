# Write EDL authoring tools once, in TypeScript

Authors need to validate, compare, format and navigate EDL before a World starts ([#116](https://github.com/odogono/odgn-ecs/issues/116)). [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md) would have us write a checker, formatter, comparison and language server in every implementation. We write them once, in TypeScript, for authors using either language. No Host depends on their output, so a second copy would double the work without making any World more portable.

What EDL means stays shared: parsing, Composition, diagnostic kinds and their source locations. When a tool shows that one of those rules is wrong, change the rule in `spec/`, the corpus and every implementation first. The checker's warnings and output, formatting, comparison output and editor features are a documented exception, and nothing the tools produce is normative.

## The tools have their own tolerant parser

The core parsers stop at the first syntax error and discard comments. An editor needs an answer while a file is half typed, and a formatter must keep every comment. The tools therefore use a tolerant parser that keeps the whole source text. The core parser remains the authority on whether EDL is valid. The two must agree on every valid file in the corpus.

## Considered options

- **Recover from errors in the core parsers.** This would change both languages for a need that no Host has.
- **Use the last version that parsed.** Completion would fail while the author is typing, and the formatter would still have no comments to keep.
