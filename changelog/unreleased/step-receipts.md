---
type: feat
scope: engine
---

Deduplicate retried Steps using transactional Step receipts (`idempotencyKey`/`idempotency_key`, optional JSON-compatible `receiptResult`/`receipt_result`, `getReceipt`/`get_receipt`, `listReceipts`/`list_receipts`, and `pruneReceipts`/`prune_receipts`) across memory and SQLite backends.
