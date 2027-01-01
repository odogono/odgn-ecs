/**
 * Deterministic Order-Statistic AVL Tree for maintaining ordered query matches
 * in O(log N) per insert, remove, rank lookup and indexed lookup.
 */
type Node<T> = {
  height: number;
  left: Node<T> | null;
  right: Node<T> | null;
  size: number;
  value: T;
};

const nodeHeight = <T>(n: Node<T> | null): number => (n ? n.height : 0);
const nodeSize = <T>(n: Node<T> | null): number => (n ? n.size : 0);

const update = <T>(n: Node<T>): Node<T> => {
  const lh = nodeHeight(n.left);
  const rh = nodeHeight(n.right);
  n.height = (lh > rh ? lh : rh) + 1;
  n.size = nodeSize(n.left) + nodeSize(n.right) + 1;
  return n;
};

const rotateRight = <T>(y: Node<T>): Node<T> => {
  const x = y.left!;
  y.left = x.right;
  x.right = y;
  update(y);
  return update(x);
};

const rotateLeft = <T>(x: Node<T>): Node<T> => {
  const y = x.right!;
  x.right = y.left;
  y.left = x;
  update(x);
  return update(y);
};

const balance = <T>(n: Node<T>): Node<T> => {
  update(n);
  const bf = nodeHeight(n.left) - nodeHeight(n.right);
  if (bf > 1) {
    if (nodeHeight(n.left!.left) < nodeHeight(n.left!.right)) {
      n.left = rotateLeft(n.left!);
    }
    return rotateRight(n);
  }
  if (bf < -1) {
    if (nodeHeight(n.right!.right) < nodeHeight(n.right!.left)) {
      n.right = rotateRight(n.right!);
    }
    return rotateLeft(n);
  }
  return n;
};

const buildBalanced = <T>(
  sorted: readonly T[],
  lo: number,
  hi: number
): Node<T> | null => {
  if (lo > hi) {
    return null;
  }
  const mid = (lo + hi) >>> 1;
  return update({
    height: 1,
    left: buildBalanced(sorted, lo, mid - 1),
    right: buildBalanced(sorted, mid + 1, hi),
    size: 1,
    value: sorted[mid]!
  });
};

export class OrderTree<T> {
  private root: Node<T> | null = null;
  private readonly compare: (a: T, b: T) => number;

  constructor(compare: (a: T, b: T) => number, sortedItems?: readonly T[]) {
    this.compare = compare;
    if (sortedItems && sortedItems.length > 0) {
      this.root = buildBalanced(sortedItems, 0, sortedItems.length - 1);
    }
  }

  get size(): number {
    return nodeSize(this.root);
  }

  clear(): void {
    this.root = null;
  }

  insert(value: T): void {
    this.root = this.insertNode(this.root, value);
  }

  private insertNode(node: Node<T> | null, value: T): Node<T> {
    if (!node) {
      return { height: 1, left: null, right: null, size: 1, value };
    }
    const cmp = this.compare(value, node.value);
    if (cmp < 0) {
      node.left = this.insertNode(node.left, value);
    } else if (cmp > 0) {
      node.right = this.insertNode(node.right, value);
    } else {
      node.value = value;
      return node;
    }
    return balance(node);
  }

  remove(value: T): boolean {
    const removed = { found: false };
    this.root = this.removeNode(this.root, value, removed);
    return removed.found;
  }

  private removeNode(
    node: Node<T> | null,
    value: T,
    removed: { found: boolean }
  ): Node<T> | null {
    if (!node) {
      return null;
    }
    const cmp = this.compare(value, node.value);
    if (cmp < 0) {
      node.left = this.removeNode(node.left, value, removed);
    } else if (cmp > 0) {
      node.right = this.removeNode(node.right, value, removed);
    } else {
      removed.found = true;
      if (!node.left) {
        return node.right;
      }
      if (!node.right) {
        return node.left;
      }
      let succ = node.right;
      while (succ.left) {
        succ = succ.left;
      }
      node.value = succ.value;
      node.right = this.removeNode(node.right, succ.value, { found: false });
    }
    return balance(node);
  }

  /** 0-based rank of `value` if present, or -1 if absent. */
  rankOf(value: T): number {
    let cur = this.root;
    let rank = 0;
    while (cur) {
      const cmp = this.compare(value, cur.value);
      if (cmp < 0) {
        cur = cur.left;
      } else if (cmp > 0) {
        rank += nodeSize(cur.left) + 1;
        cur = cur.right;
      } else {
        return rank + nodeSize(cur.left);
      }
    }
    return -1;
  }

  /** Element at 0-based `index`, or undefined when out of range. */
  at(index: number): T | undefined {
    if (index < 0 || index >= this.size) {
      return undefined;
    }
    let cur = this.root;
    let remaining = index;
    while (cur) {
      const leftCount = nodeSize(cur.left);
      if (remaining < leftCount) {
        cur = cur.left;
      } else if (remaining > leftCount) {
        remaining -= leftCount + 1;
        cur = cur.right;
      } else {
        return cur.value;
      }
    }
    return undefined;
  }
}
