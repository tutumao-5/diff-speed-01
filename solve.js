// diff-speed-01: a faster drop-in for makefun-diff 1.0.0.
//
// The task: run(input) must return, for { old, new }, exactly the patch
// makefun-diff 1.0.0 returns: same lines, same Myers edit script (common
// prefix, then common suffix, then the greedy search that keeps, on each
// diagonal, the path reaching furthest into the old text and takes the
// deletion when a deletion and an insertion reach the same point), same
// hunks (3 lines of context, runs at most 6 kept lines apart share one).
//
// This file is an original implementation of that same rule, written to be
// fast. The reference (jsdiff-derived, in the kit) builds one heap object
// per (d, k) step with a linked list of path components; this file instead
// runs the same search over the line arrays in flat Int32Arrays, keeping
// the V table of every d in one flat trace and backtracking from the first
// (d, k) that reaches both ends. Same iteration order (d ascending, k
// ascending), same tie-break (deletion on a tie), same end-of-text bounds,
// so the script it finds is the same script the reference finds.
//
// The search loop itself touches no line: it is pure integer arithmetic on
// V, so lines stay strings and the snake is the only place lines are
// compared (a few tens of thousands of steps per case, against millions of
// search steps). The loop keeps running indices into the previous V slice
// and the current one, so each step is two loads, a compare, a store and
// three pointer bumps, with a bounds decision only on the edge diagonals.

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** Op codes for the edit script, in order. */
const OP_KEEP = 0;
const OP_DEL = 1;
const OP_INS = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + (parts[last] !== '' ? 1 : 0));
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  return lines;
}

/**
 * Myers's greedy search over A[aStart..aStart+N) into B[bStart..bStart+M),
 * returning the edit script as op codes in order. This is the reference's
 * search with the same order and tie-break, over flat arrays:
 * for d = 0, 1, ... and k = -d..d step 2, x is the furthest of the deletion
 * from k-1 (x = V[k-1]+1) and the insertion from k+1 (x = V[k+1]), the
 * deletion winning a tie; a candidate is refused when it would consume a
 * line past the end of its text; the snake then follows every run of equal
 * lines. The first (d, k) whose snake reaches both ends wins, and the
 * script is recovered by walking the stored V tables back down.
 */
function myersOps(A, aStart, N, B, bStart, M) {
  if (N === 0 && M === 0) return [];
  const maxD = N + M;
  // Flat trace: slice d starts at off[d] and holds V[d][k] for k in [-d, d]
  // at off[d] + (k + d); -1 means that diagonal holds no path.
  let trace = N < 65535 && M < 65535 ? new Uint16Array(1 << 22) : new Int32Array(1 << 22);
  const NONE = N < 65535 && M < 65535 ? 0xffff : -1;
  let traceLen = 0;
  const off = new Int32Array(maxD + 1);
  let winner = null;
  for (let d = 0; d <= maxD; d++) {
    const start = traceLen;
    off[d] = start;
    const need = start + 2 * d + 1;
    if (need > trace.length) {
      let cap = trace.length;
      while (cap < need) cap *= 2;
      const next = new trace.constructor(cap);
      next.set(trace.subarray(0, traceLen));
      trace = next;
    }
    if (d === 0) {
      let x = 0;
      let y = 0;
      while (x < N && y < M && A[aStart + x] === B[bStart + y]) {
        x++;
        y++;
      }
      trace[start] = x;
      traceLen = start + 1;
      if (x >= N && y >= M) {
        winner = { d: 0, k: 0, x, y };
        break;
      }
      continue;
    }
    // Running indices: V[d-1][k-1] at iDel, V[d-1][k+1] at iIns, the slot
    // for V[d][k] at iW; each advances by 2 as k advances by 2. Only the
    // edge diagonals need a decision: k = -d has no deletion source,
    // k = d has no insertion source.
    const prevOff = off[d - 1];
    let iDel = prevOff - 2;
    let iIns = prevOff;
    let iW = start;
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      const vDel = k === -d ? NONE : trace[iDel];
      const vIns = k === d ? NONE : trace[iIns];
      // A deletion is refused when the old text has no line left to delete
      // (its furthest point already consumed the old text); an insertion
      // when the new text has no line left to insert.
      const delX = vDel !== NONE && vDel < N ? vDel + 1 : -1;
      const insX = vIns !== NONE && vIns - k <= M ? vIns : -1;
      iDel += 2;
      iIns += 2;
      if (delX === -1 && insX === -1) {
        trace[iW] = NONE;
        iW += 2;
        continue;
      }
      // Deletion wins a tie, exactly as the reference's byDeletion >= byInsertion.
      let x = delX >= insX ? delX : insX;
      let y = x - k;
      while (x < N && y < M && A[aStart + x] === B[bStart + y]) {
        x++;
        y++;
      }
      trace[iW] = x;
      iW += 2;
      if (x >= N && y >= M) {
        winner = { d, k, x, y };
        done = true;
        break;
      }
    }
    traceLen = start + 2 * d + 1;
    if (done) break;
  }
  if (winner === null) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from the winning (d, k): undo one edit per d, walking each
  // snake back over its kept lines, then the d = 0 snake back to (0, 0).
  const { d: D, k: K, x: Xf, y: Yf } = winner;
  const rev = [];
  let x = Xf;
  let y = Yf;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const prevOff = off[d - 1];
    const prevLo = -(d - 1);
    const prevHi = d - 1;
    const prevV = (kk) => {
      if (kk < prevLo || kk > prevHi) return -1;
      const v = trace[prevOff + (kk + (d - 1))];
      return v === NONE ? -1 : v;
    };
    const vDel = prevV(k - 1);
    const vIns = prevV(k + 1);
    const delX = vDel !== -1 && vDel < N ? vDel + 1 : -1;
    const insX = vIns !== -1 && vIns - k <= M ? vIns : -1;
    if (delX === -1 && insX === -1) throw new Error('diff-speed-01: backtrack lost its path');
    if (delX >= insX) {
      const px = vDel;
      const py = vDel - (k - 1);
      while (x > delX) {
        rev.push(OP_KEEP);
        x--;
        y--;
      }
      rev.push(OP_DEL);
      x = px;
      y = py;
      k = k - 1;
    } else {
      const px = vIns;
      const py = vIns - (k + 1);
      while (y > py + 1) {
        rev.push(OP_KEEP);
        x--;
        y--;
      }
      rev.push(OP_INS);
      x = px;
      y = py;
      k = k + 1;
    }
  }
  while (x > 0) {
    rev.push(OP_KEEP);
    x--;
    y--;
  }
  rev.reverse();
  return rev;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = splitLines(input.old);
  const bLines = splitLines(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aLines[prefix] === bLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aLines[n - 1 - suffix] === bLines[m - 1 - suffix]) suffix++;

  // The edit script of the middle, as runs: [{ kind, count }], in order.
  const mid = myersOps(aLines, prefix, n - prefix - suffix, bLines, prefix, m - prefix - suffix);
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const op of mid) pushRun(op === OP_KEEP ? KEEP : op === OP_DEL ? DELETE : INSERT, 1);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, aLines[at]));
  }
  return out.join('');
}
