"use strict";
// Core counter for large inputs: single pass over the raw buffer, returns
// the answer bytes. Lines up to 48 bytes are scanned and hashed in one
// fused loop (two interleaved FNV-1a chains to break the multiply
// dependency); longer lines are located with the native memchr
// (Buffer.indexOf) and hashed from head/middle/tail words. Equality is
// always verified byte-for-byte before a count is incremented, so sampled
// hashing can only affect collision rates, never correctness. Slots are
// stride-3 [hash, start+1, count] in one Int32Array; line length is
// recovered from the terminator position, so it is not stored.
// Top-10 extraction only visits slots that reached count 2 (the repeat
// list): if at least ten lines repeat, no count-1 line can place, so the
// full table scan is skipped; otherwise it falls back to a full scan.
// Initial capacity is sized by input size (small inputs are the
// distinct-heavy ones, so they get a denser table) and growth triggers
// at 85% load instead of 70%, avoiding a late rehash when the distinct
// count lands just past the old threshold.
module.exports = function run(buf) {
  const n = buf.length;
  const capDiv = n < 2500000 ? 16 : 64;
  let cap = 1024;
  while (cap < 524288 && cap * capDiv < n) cap <<= 1;
  let mask = cap - 1;
  let growAt = (cap * 0.85) | 0;
  let table = new Int32Array(cap * 3);
  let distinct = 0;
  let repeats = [];
  function grow() {
    const old = table;
    cap <<= 1;
    mask = cap - 1;
    growAt = (cap * 0.85) | 0;
    table = new Int32Array(cap * 3);
    repeats = [];
    for (let i = 0; i < old.length; i += 3) {
      const sp1 = old[i + 1];
      if (!sp1) continue;
      let slot = old[i] & mask;
      while (table[slot * 3 + 1]) slot = (slot + 1) & mask;
      table[slot * 3] = old[i];
      table[slot * 3 + 1] = sp1;
      table[slot * 3 + 2] = old[i + 2];
      if (old[i + 2] >= 2) repeats.push(slot);
    }
  }
  let pos = 0;
  while (pos < n) {
    let h = 2166136261 | 0;
    let h2 = 42424242 | 0;
    let i = pos;
    const lim = pos + 48 < n ? pos + 48 : n;
    while (i < lim) {
      const c = buf[i];
      if (c === 10) break;
      h = Math.imul(h ^ c, 16777619);
      if (i + 1 >= lim || buf[i + 1] === 10) { i++; break; }
      h2 = Math.imul(h2 ^ buf[i + 1], 16777619);
      i += 2;
    }
    let end;
    if (i < n && buf[i] === 10) end = i;
    else if (i >= n) end = n;
    else {
      end = buf.indexOf(10, i);
      if (end === -1) end = n;
    }
    const len = end - pos;
    if (len !== 0) {
      if (len > 48) {
        const a = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16) | (buf[pos + 3] << 24);
        const b = buf[end - 4] | (buf[end - 3] << 8) | (buf[end - 2] << 16) | (buf[end - 1] << 24);
        const m = pos + (len >> 1);
        const c = buf[m] | (buf[m + 1] << 8) | (buf[m + 2] << 16) | (buf[m + 3] << 24);
        h = Math.imul(a ^ len, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ Math.imul(c, 0xc2b2ae35);
      } else {
        h = Math.imul((h ^ h2) ^ len, 16777619);
      }
      h ^= h >>> 16;
      h = Math.imul(h, 0x45d9f3b);
      h ^= h >>> 16;
      let slot = h & mask;
      for (;;) {
        const idx = slot * 3;
        const sp1 = table[idx + 1];
        if (sp1 === 0) {
          table[idx] = h;
          table[idx + 1] = pos + 1;
          table[idx + 2] = 1;
          if (++distinct > growAt) grow();
          break;
        }
        if (table[idx] === h) {
          const s = sp1 - 1;
          // Same length iff the stored line also terminates at s+len.
          if (s + len === n || buf[s + len] === 10) {
            let eq = true;
            if (len > 32) {
              eq = buf.compare(buf, s, s + len, pos, end) === 0;
            } else {
              for (let j = 0; j < len; j++) {
                if (buf[s + j] !== buf[pos + j]) { eq = false; break; }
              }
            }
            if (eq) {
              if (++table[idx + 2] === 2) repeats.push(slot);
              break;
            }
          }
        }
        slot = (slot + 1) & mask;
      }
    }
    pos = end + 1;
  }

  function lineLen(start) {
    const e = buf.indexOf(10, start);
    return (e === -1 ? n : e) - start;
  }
  function lineCmp(aStart, aLen, bStart, bLen) {
    const m = aLen < bLen ? aLen : bLen;
    if (m > 64) {
      const d = buf.compare(buf, bStart, bStart + m, aStart, aStart + m);
      if (d !== 0) return d;
    } else {
      for (let i = 0; i < m; i++) {
        const d = buf[aStart + i] - buf[bStart + i];
        if (d !== 0) return d;
      }
    }
    return aLen - bLen;
  }
  const top = []; // [count, start, len], best first
  function consider(count, start, len) {
    if (top.length === 10 && count < top[9][0]) return;
    if (top.length === 10 && count === top[9][0] &&
        lineCmp(start, len, top[9][1], top[9][2]) >= 0) return;
    let j = top.length < 10 ? top.length : 9;
    while (j > 0) {
      const prev = top[j - 1];
      if (prev[0] > count) break;
      if (prev[0] === count && lineCmp(prev[1], prev[2], start, len) < 0) break;
      j--;
    }
    top.splice(j, 0, [count, start, len]);
    if (top.length > 10) top.length = 10;
  }
  if (repeats.length >= 10) {
    for (let r = 0; r < repeats.length; r++) {
      const idx = repeats[r] * 3;
      const count = table[idx + 2];
      // Most repeaters never threaten tenth place; skip their length
      // lookup (a memchr) entirely.
      if (top.length === 10 && count < top[9][0]) continue;
      const start = table[idx + 1] - 1;
      consider(count, start, lineLen(start));
    }
  } else {
    for (let i = 0; i < table.length; i += 3) {
      const sp1 = table[i + 1];
      if (sp1 === 0) continue;
      const count = table[i + 2];
      if (top.length === 10 && count < top[9][0]) continue;
      const start = sp1 - 1;
      consider(count, start, lineLen(start));
    }
  }
  const parts = [];
  for (const [count, start, len] of top) {
    parts.push(Buffer.from(count + " ", "latin1"),
               buf.subarray(start, start + len),
               Buffer.from("\n", "latin1"));
  }
  return parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
};
