import type { Eid, StoreBackend } from './backend';
import type { Component } from './component';
import { StoreError } from './error';
import type { DeletionClosure } from './observer-helpers';
import type { QuerySubscriberHook } from './subscriptions';

/** A full snapshot only needs restore. Incremental state also absorbs inner changes. */
type Checkpoint = {
  mergeFrom?(inner: Checkpoint): void;
  restore(): void;
};

// Each participant has a stable capture function. It doubles as its key.
type Capture = () => Checkpoint;

type EntityObserver = {
  committed(): void;
  created(eid: Eid): void;
  reconcile(outer: boolean): void;
  restored(eid: Eid, previous: number): void;
};

// Only the Store knows when an atomic operation has succeeded. Preparation
// returns a completion function, discarded on failure.
type Complete = (() => void) | undefined;

export type SystemContextType = 'step' | 'frame';
export type SystemOutcome = 'returned' | 'threw' | 'fulfilled' | 'rejected';
export type SystemSource = 'caller' | 'engine' | 'frame';
export type SystemMatches = readonly (Eid | readonly [Eid, unknown])[] | null;

type EndSystem = (outcome: SystemOutcome, result?: unknown) => void;
type CaptureOutcome = (
  durationMs: number,
  outcome: SystemOutcome,
  result?: unknown
) => void;

type ChangeRecorder = {
  context(type: SystemContextType, at: number): void;
  deletion(id: Eid): Complete;
  detach(): void;
  fail(error: unknown): void;
  finish(count: number): void;
  open(replacement: boolean): void;
  removal(id: Eid, name: string): Complete;
  rollback(count?: number): void;
  system(
    name: string | { name: string },
    source: SystemSource,
    at: number,
    matches: SystemMatches
  ): CaptureOutcome | undefined;
  unconfirmed(active: boolean): void;
  write(
    component: Component,
    rows: Parameters<StoreBackend['write']>[1]
  ): Complete;
};

class ChangeRecorders extends Set<ChangeRecorder> {
  each(run: (recorder: ChangeRecorder) => void) {
    for (const recorder of this) {
      try {
        run(recorder);
      } catch (error) {
        recorder.fail(error);
      }
    }
  }

  prepare(capture: (recorder: ChangeRecorder) => Complete) {
    const batches = new Map<ChangeRecorder, Complete>();
    this.each(recorder => batches.set(recorder, capture(recorder)));
    return () => this.each(recorder => batches.get(recorder)?.());
  }
}

class QuerySubscribers extends Set<QuerySubscriberHook> {
  each(run: (sub: QuerySubscriberHook) => void) {
    for (const sub of this) {
      try {
        run(sub);
      } catch (error) {
        sub.fail(error);
      }
    }
  }

  prepare(capture: (sub: QuerySubscriberHook) => Complete) {
    const batches = new Map<QuerySubscriberHook, Complete>();
    this.each(sub => batches.set(sub, capture(sub)));
    return () => this.each(sub => batches.get(sub)?.());
  }
}

class Transaction {
  readonly checkpoints = new Map<Capture, Checkpoint>();
  readonly generations = new Map<Eid, number>();
  readonly name?: string;

  constructor(name?: string) {
    this.name = name;
  }

  /** Merge oldest first. The earliest saved value wins, even across ID reuse. */
  mergeFrom(inner: Transaction) {
    for (const [eid, previous] of inner.generations) {
      if (!this.generations.has(eid)) {
        this.generations.set(eid, previous);
      }
    }
    for (const [capture, checkpoint] of inner.checkpoints) {
      const existing = this.checkpoints.get(capture);
      if (existing) {
        existing.mergeFrom?.(checkpoint);
      } else {
        // A lazy participant first used inside a released savepoint now
        // belongs to the enclosing transaction, with its original snapshot.
        this.checkpoints.set(capture, checkpoint);
      }
    }
  }
}

/** One stack for Store state and all in-process rollback participants.
 * A backend failure leaves the stack intact until the operation succeeds. */
export class StoreTransactions {
  private readonly backend: StoreBackend;
  private readonly components: Map<string, Component>;
  private readonly eager = new Set<Capture>();
  private readonly observers = new Set<WeakRef<EntityObserver>>();
  private readonly owners = new WeakMap<object, EntityObserver>();
  private readonly generations = new Map<Eid, number>();
  private readonly stack: Transaction[] = [];
  /** Only allocated while a Host has a recorder attached. */
  private recorders?: ChangeRecorders;
  /** Only allocated while a Host has a Query subscription attached. */
  private subscriptions?: QuerySubscribers;
  private nextGeneration = 1;
  private executionDepth = 0;
  /** No gameplay may run after an uncertain Reload commit or rollback. */
  recoveryRequired = false;
  closed = false;

  private checkExecution() {
    if (this.recoveryRequired) {
      throw new Error('Reload requires recovery from committed World state');
    }
  }

  /** @internal Register one recorder until it detaches or fails. */
  observeChanges(recorder: ChangeRecorder) {
    const group = (this.recorders ??= new ChangeRecorders());
    group.add(recorder);
    return () => {
      group.delete(recorder);
      if (!group.size) {
        this.recorders = undefined;
      }
    };
  }

  /** @internal Register one Query subscription until it disposes or fails. */
  observeSubscriptions(subscriber: QuerySubscriberHook) {
    const group = (this.subscriptions ??= new QuerySubscribers());
    group.add(subscriber);
    return () => {
      group.delete(subscriber);
      if (!group.size) {
        this.subscriptions = undefined;
      }
    };
  }

  /** @internal Run the returned completion only after the backend succeeds. */
  prepareWrite(
    component: Component,
    rows: Parameters<StoreBackend['write']>[1]
  ) {
    const r = this.recorders?.prepare(rec => rec.write(component, rows));
    const s = this.subscriptions?.prepare(sub => sub.write(component, rows));
    if (!r && !s) {
      return undefined;
    }
    return () => {
      r?.();
      s?.();
    };
  }

  prepareRemoval(id: Eid, name: string) {
    const r = this.recorders?.prepare(rec => rec.removal(id, name));
    const s = this.subscriptions?.prepare(sub => sub.removal(id, name));
    if (!r && !s) {
      return undefined;
    }
    return () => {
      r?.();
      s?.();
    };
  }

  prepareDeletion(id: Eid, getClosure: () => DeletionClosure) {
    const r = this.recorders?.prepare(rec => rec.deletion(id));
    const s = this.subscriptions?.prepare(sub => sub.deletion(id, getClosure));
    if (!r && !s) {
      return undefined;
    }
    return () => {
      r?.();
      s?.();
    };
  }

  recordDefinition(name: string) {
    this.subscriptions?.each(sub => sub.defined(name));
  }

  recordContext(type: SystemContextType, at: number) {
    this.recorders?.each(r => r.context(type, at));
  }

  startSystem(
    name: string | { name: string },
    source: SystemSource,
    at: number,
    matches: SystemMatches
  ): EndSystem | undefined {
    const recorders = this.recorders;
    if (!recorders) {
      return;
    }
    const ends = new Map<ChangeRecorder, CaptureOutcome>();
    let start = 0;
    recorders.each(recorder => {
      const capture = recorder.system(name, source, at, matches);
      if (capture) {
        // Share the last start and first finish across recorders, excluding
        // the cost of collecting matches and publishing outcomes.
        start = performance.now();
        ends.set(recorder, capture);
      }
    });
    if (ends.size) {
      return (outcome, result) => {
        let duration: number | undefined;
        recorders.each(recorder =>
          ends.get(recorder)?.(
            (duration ??= performance.now() - start),
            outcome,
            result
          )
        );
      };
    }
  }

  detachObservers() {
    this.recorders?.each(r => r.detach());
    this.subscriptions?.each(s => s.close());
  }

  // A backend can finish a commit and then lose its acknowledgement.
  // Keep notes only if the Host can still retry or roll back the transaction.
  private unconfirmed(release?: string) {
    this.recorders?.each(r => {
      const active = this.backend.inTransaction();
      // Only an outermost release attempts a commit. A failed inner
      // release leaves the enclosing transaction's executions tentative.
      if (!active || release === undefined || this.target(release) === 0) {
        r.unconfirmed(active);
      }
    });
    this.subscriptions?.each(s => {
      const active = this.backend.inTransaction();
      if (!active || release === undefined || this.target(release) === 0) {
        s.unconfirmed(active);
      }
    });
  }

  /** Also guard direct Systems, Pumps and Step hooks outside a transaction. */
  get busy() {
    return this.executionDepth > 0 || this.backend.inTransaction();
  }

  /** Guard a synchronous callback without observing or wrapping its result. */
  duringExecution<R>(run: () => R): R {
    this.checkExecution();
    this.executionDepth++;
    try {
      return run();
    } finally {
      this.executionDepth--;
    }
  }

  /** A Step stays busy until its input and completion hook have finished. */
  async duringAsyncExecution<R>(run: () => Promise<R>): Promise<R> {
    this.checkExecution();
    this.executionDepth++;
    try {
      return await run();
    } finally {
      this.executionDepth--;
    }
  }

  constructor(backend: StoreBackend, components: Map<string, Component>) {
    this.backend = backend;
    this.components = components;
  }

  /** Register eager snapshots during Store setup, before any transaction. */
  register(capture: Capture) {
    this.eager.add(capture);
  }

  current<T extends Checkpoint>(capture: () => T): T | undefined {
    // Entries are always keyed by the function that produced them.
    return this.stack.at(-1)?.checkpoints.get(capture) as T | undefined;
  }

  /** Save on first use. No reference survives the enclosing transaction. */
  remember(capture: Capture) {
    const tx = this.stack.at(-1);
    if (tx && !tx.checkpoints.has(capture)) {
      tx.checkpoints.set(capture, capture());
    }
  }

  /** @internal Rebuilding a Script Group must not keep the old one alive. */
  observeEntities(owner: object, observer: EntityObserver) {
    this.owners.set(owner, observer);
    this.observers.add(new WeakRef(observer));
  }

  private notify(change: (observer: EntityObserver) => void) {
    for (const ref of this.observers) {
      const observer = ref.deref();
      if (observer) {
        change(observer);
      } else {
        this.observers.delete(ref);
      }
    }
  }

  /** @internal Reconcile Receivers after a backend delete, including cascades. */
  recordDeletion() {
    this.notify(observer => observer.reconcile(this.stack.length === 0));
  }

  generation(eid: Eid) {
    return this.generations.get(eid) ?? 0;
  }

  // Deletion leaves the generation in place. Only an explicit insertion
  // can overwrite it before the next take. Retain the earliest one for
  // removed Components, including across nested releases and rollbacks.
  private changeGenerations = new Map<Eid, number>();

  private readonly captureChangeGenerations = () => {
    const saved = new Map(this.changeGenerations);
    return {
      restore: () => {
        this.changeGenerations = saved;
      }
    };
  };

  removalGeneration(eid: Eid) {
    return this.changeGenerations.get(eid) ?? this.generation(eid);
  }

  recordExplicitCreation(eid: Eid) {
    if (!this.changeGenerations.has(eid)) {
      this.remember(this.captureChangeGenerations);
      this.changeGenerations.set(eid, this.generation(eid));
    }
    this.recordCreation(eid);
  }

  takeChangeNotes() {
    const notes = this.backend.takeChanges();
    if (this.changeGenerations.size) {
      this.remember(this.captureChangeGenerations);
      this.changeGenerations.clear();
    }
    return notes;
  }

  recordCreation(eid: Eid) {
    const tx = this.stack.at(-1);
    if (tx && !tx.generations.has(eid)) {
      tx.generations.set(eid, this.generation(eid));
    }
    // Never give a rolled-back creation's token to a later Entity.
    this.generations.set(eid, this.nextGeneration++);
    this.notify(observer => observer.created(eid));
    this.subscriptions?.each(s => s.created(eid));
  }

  private snapshot(name?: string, skip?: Capture) {
    const tx = new Transaction(name);
    for (const capture of this.eager) {
      if (capture !== skip) {
        tx.checkpoints.set(capture, capture());
      }
    }
    return tx;
  }

  /** Refuse misuse before the backend sees it (spec/store.md#transactions). */
  private requireOpen(savepoint?: string) {
    if (!this.backend.inTransaction()) {
      throw new StoreError('invalid_transaction', 'No transaction is open.');
    }
    if (savepoint !== undefined && this.target(savepoint) < 0) {
      throw new StoreError(
        'invalid_transaction',
        `No savepoint named '${savepoint}' is open.`
      );
    }
  }

  begin(kind: 'transaction' | 'replacement' = 'transaction') {
    if (this.backend.inTransaction()) {
      throw new StoreError(
        'invalid_transaction',
        'A transaction or savepoint is already open. Nest with a savepoint.'
      );
    }
    const tx = this.snapshot();
    this.backend.begin();
    this.stack.push(tx);
    this.recorders?.each(r => r.open(kind === 'replacement'));
    this.subscriptions?.each(s => s.open(kind === 'replacement'));
  }

  savepoint(name: string, skip?: Capture) {
    const tx = this.snapshot(name, skip);
    this.backend.savepoint(name);
    this.stack.push(tx);
    this.recorders?.each(r => r.open(false));
    this.subscriptions?.each(s => s.open(false));
  }

  /** Without an explicit begin, the outermost savepoint starts the transaction. */
  private target(name?: string) {
    const index = this.stack.findLastIndex(tx => tx.name === name);
    return name === undefined ? Math.max(index, 0) : index;
  }

  commit() {
    this.requireOpen();
    try {
      this.backend.commit();
    } catch (error) {
      this.unconfirmed();
      throw error;
    }
    this.finish(this.target());
  }

  private finish(index: number) {
    const count = this.stack.length - index;
    this.recorders?.each(r => r.finish(count));
    this.subscriptions?.each(s => s.finish(count));
    this.stack.length = index;
    if (index === 0) {
      this.notify(observer => observer.committed());
    }
  }

  release(name: string) {
    this.requireOpen(name);
    try {
      this.backend.release(name);
    } catch (error) {
      this.unconfirmed(name);
      throw error;
    }
    const index = this.target(name);
    const parent = this.stack[index - 1];
    if (parent) {
      for (let i = index; i < this.stack.length; i++) {
        parent.mergeFrom(this.stack[i]!);
      }
    }
    this.finish(index);
  }

  rollback(name?: string) {
    this.requireOpen(name);
    if (name === undefined) {
      this.backend.rollback();
    } else {
      this.backend.rollbackTo(name);
    }
    const index = this.target(name);
    const count = this.stack.length - index;
    this.recorders?.each(r => r.rollback(count));
    this.subscriptions?.each(s => s.rollback(count));
    const target = this.stack[index];
    if (target) {
      for (let i = index + 1; i < this.stack.length; i++) {
        target.mergeFrom(this.stack[i]!);
      }
      this.stack.length = index;
      for (const [eid, previous] of target.generations) {
        if (previous === 0) {
          this.generations.delete(eid);
        } else {
          this.generations.set(eid, previous);
        }
        this.notify(observer => observer.restored(eid, previous));
      }
    }

    // Proxies read through the Store during restoration. Restore all Store
    // state first, then participants in capture order.
    this.components.clear();
    for (const c of this.backend.definitions()) {
      this.components.set(c.name, c);
    }
    if (target) {
      for (const checkpoint of target.checkpoints.values()) {
        checkpoint.restore();
      }
    }
    this.notify(observer => observer.reconcile(this.stack.length === 0));
  }

  inSavepoint<T>(name: string, fn: () => T, skip?: Capture): T {
    this.savepoint(name, skip);
    try {
      const result = fn();
      this.release(name);
      return result;
    } catch (error) {
      this.rollback(name);
      throw error;
    }
  }
}
