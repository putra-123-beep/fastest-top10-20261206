"use strict";
// Core counter for large inputs: single pass over the raw buffer, returns
// the answer bytes. Lines up to 48 bytes are scanned and hashed word at
// a time: DataView reads 4 bytes per step, a SWAR zero-byte test finds
// the LF inside the word, and one FNV-1a chain over the words (final
// partial word masked to the bytes before the LF) hashes every byte, so
// structured lines sharing head/middle/tail words cannot collide en
// masse the way sampled hashing does. Longer lines are located with the
// native memchr (Buffer.indexOf) and hashed from head/middle/tail words.
// Equality is always verified byte-for-byte before a count is
// incremented (8-byte Float64 chunks for 8..64-byte lines, with a byte
// recheck of any chunk that reads as zero or NaN, where float equality
// alone would not prove byte equality), so sampled hashing of long
// lines can only affect collision rates, never correctness. Slots are
// stride-3 [hash, start+1, count] in one Int32Array; line length is
// recovered from the terminator position, so it is not stored.
// Top-10 extraction only visits slots that reached count 2 (the repeat
// list): if at least ten lines repeat, no count-1 line can place, so
// the full table scan is skipped; otherwise it falls back to a full scan.
// Initial capacity is sized by input size (small inputs are the
// distinct-heavy ones, so they get a denser table) and growth triggers
// at 85% load instead of 70%, avoiding a late rehash when the distinct
// count lands just past the old threshold. Probing is quadratic
// (triangular offsets, which cycle the whole power-of-two table):
// it breaks up the primary clustering linear probing suffers on
// distinct-heavy inputs. The final hash mix is a single xor-shift
// for lines up to 48 bytes (their full-content FNV chain is already
// well spread); sampled long-line hashes keep the stronger mix.
// Adaptive deferred insertion: on inputs >=128 KiB a 4-window sample
// (<=512 lines per window, <=128 under 1 MiB so sampling stays cheap
// on small inputs) estimates the distinct ratio. Only when >90% of
// sampled lines are distinct (>95% under 1 MiB, where the smaller
// sample overstates distinctness) does the counter switch to a
// direct-mapped first-occurrence cache: a line seen for the first
// time is recorded there and kept out of the main table, so
// distinct-heavy inputs skip most table probes and equality checks.
// An apparent second occurrence is verified byte-for-byte against
// the recorded first occurrence before entering the table at count
// 2 (a cache collision enters at count 1 instead), and recorded
// singletons are merged into the top-10 when fewer than ten lines
// repeat, so the result stays exact in both modes.
module.exports = function run(buf) {
  const n = buf.length;
  const dv = new DataView(buf.buffer, buf.byteOffset, n);
  const capDiv = n < 2500000 ? 16 : 32;
  let cap = 1024;
  while (cap < 524288 && cap * capDiv < n) cap <<= 1;
  let mask = cap - 1;
  let growAt = (cap * 0.85) | 0;
  let table = new Int32Array(cap * 3);
  let distinct = 0;
  let repeats = [];
  // Sample 4 windows to pick a strategy: bloom-deferred insertion wins
  // only when almost every line is distinct; packed keys win only for
  // short lines; otherwise the plain table is fastest.
  let mode = 0;
  if (n >= 131072) {
    const win = n < 1048576 ? 4096 : 16384;
    const seenTab = new Int32Array(4096);
    let seenCount = 0;
    let sLines = 0, sBytes = 0;
    for (let k = 0; k < 4; k++) {
      let s = (n * k) >> 2;
      if (k) { const nl = buf.indexOf(10, s); if (nl === -1) break; s = nl + 1; }
      const e = s + win < n ? s + win : n;
      let p = s;
      let wLines = 0;
      while (p < e && wLines < (n < 1048576 ? 128 : 512)) {
        const nl = buf.indexOf(10, p);
        if (nl === -1 || nl > e) break;
        const len = nl - p;
        if (len) {
          let hh = 2166136261 | 0;
          if (len <= 1024) {
            let j = p;
            const lim2 = nl - 3;
            while (j < lim2) { hh = Math.imul(hh ^ dv.getUint32(j, true), 16777619); j += 4; }
            let w = 0;
            for (let b = j; b < nl; b++) w |= buf[b] << ((b - j) * 8);
            hh = Math.imul(hh ^ w, 16777619);
          } else {
            hh = Math.imul(hh ^ dv.getUint32(p, true), 16777619);
            hh = Math.imul(hh ^ dv.getUint32(p + (len >> 1), true), 16777619);
            hh = Math.imul(hh ^ dv.getUint32(nl - 4, true), 16777619);
          }
          hh = Math.imul(hh ^ len, 16777619);
          hh ^= hh >>> 16;
          if (hh === 0) hh = 1;
          let sslot = hh & 4095;
          while (seenTab[sslot] !== 0 && seenTab[sslot] !== hh) sslot = (sslot + 1) & 4095;
          if (seenTab[sslot] === 0) { seenTab[sslot] = hh; seenCount++; }
          sLines++; sBytes += len; wLines++;
        }
        p = nl + 1;
      }
    }
    if (sLines > 0) {
      if (seenCount * 20 > sLines * (n < 1048576 ? 19 : 18)) mode = 1;
    }
  }
  let bcap = 1024;
  while (bcap < 4194304 && bcap * 8 < n) bcap <<= 1;
  const bmask = bcap - 1;
  const first = mode === 1 ? new Int32Array(bcap) : null;
  let singlePos = new Int32Array(4096);
  let singleLen = new Int32Array(4096);
  let singleCount = 0;
  const repeatFirst = [];
  function eqLine(s, p, len) {
    if (s + len !== n && buf[s + len] !== 10) return false;
    for (let j = 0; j < len; j++) if (buf[s + j] !== buf[p + j]) return false;
    return true;
  }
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
      let st = 0;
      while (table[slot * 3 + 1]) slot = (slot + ++st) & mask;
      table[slot * 3] = old[i];
      table[slot * 3 + 1] = sp1;
      table[slot * 3 + 2] = old[i + 2];
      if (old[i + 2] >= 2) repeats.push(slot);
    }
  }
  let pos = 0;
  while (pos < n) {
    let h = 2166136261 | 0;
    let i = pos;
    const lim = pos + 48 < n - 3 ? pos + 48 : n - 3;
    let end = -1;
    while (i < lim) {
      const w = dv.getUint32(i, true) | 0;
      const x = w ^ 0x0a0a0a0a;
      const z = (x - 0x01010101) & ~x & 0x80808080;
      if (z) {
        // Lowest flagged byte is the first LF (a borrow false-positive
        // can only appear in a higher byte than a true LF).
        const k = (31 - Math.clz32(z & -z)) >> 3;
        end = i + k;
        const masked = k === 0 ? 0 : w & ((1 << (k * 8)) - 1);
        h = Math.imul(h ^ masked, 16777619);
        break;
      }
      h = Math.imul(h ^ w, 16777619);
      i += 4;
    }
    if (end === -1) {
      end = buf.indexOf(10, i);
      if (end === -1) end = n;
    }
    const len = end - pos;
    if (len !== 0) {
      if (len > 48) {
        h = Math.imul(dv.getUint32(pos, true) ^ len, 0x9e3779b1) ^
            Math.imul(dv.getUint32(end - 4, true), 0x85ebca6b) ^
            Math.imul(dv.getUint32(pos + (len >> 1), true), 0xc2b2ae35);
      } else if (i >= lim) {
        // Scan stopped at the 48-byte cap or the buffer tail, not at
        // an LF: finish the remaining masked words byte by byte so
        // the hash matches the same line hashed by the SWAR path
        // elsewhere in the buffer (covers the len===48 boundary,
        // where the LF sits in the unscanned thirteenth word).
        let j = i;
        while (j < end) {
          let w = 0;
          const chunk = end - j < 4 ? end - j : 4;
          for (let b = 0; b < chunk; b++) w |= buf[j + b] << (b * 8);
          h = Math.imul(h ^ w, 16777619);
          j += 4;
        }
        if (len % 4 === 0) {
          // SWAR path hashes a masked zero word at the LF position.
          h = Math.imul(h, 16777619);
        }
        h = Math.imul(h ^ len, 16777619);
      } else {
        h = Math.imul(h ^ len, 16777619);
      }
      h ^= h >>> 16;
      if (len > 48) { h = Math.imul(h, 0x45d9f3b); h ^= h >>> 16; }
      let defer = 0;
      let fpos = 0;
      if (mode === 1) {
        const bslot = (h >>> 8) & bmask;
        fpos = first[bslot];
        if (fpos === 0) {
          first[bslot] = pos + 1;
          defer = 1;
          if (repeats.length < 10) {
            if (singleCount === singlePos.length) {
              const np = new Int32Array(singlePos.length * 2); np.set(singlePos); singlePos = np;
              const nl2 = new Int32Array(singleLen.length * 2); nl2.set(singleLen); singleLen = nl2;
            }
            singlePos[singleCount] = pos; singleLen[singleCount] = len; singleCount++;
          }
        }
      }
      if (!defer) {
      let slot = h & mask;
      let st = 0;
      for (;;) {
        const idx = slot * 3;
        const sp1 = table[idx + 1];
        if (sp1 === 0) {
          const isRep = mode === 1 && eqLine(fpos - 1, pos, len);
          table[idx] = h;
          table[idx + 1] = isRep ? fpos : pos + 1;
          table[idx + 2] = isRep ? 2 : 1;
          if (isRep) { repeats.push(slot); repeatFirst.push(fpos - 1); }
          if (++distinct > growAt) grow();
          break;
        }
        if (table[idx] === h) {
          const s = sp1 - 1;
          // Same length iff the stored line also terminates at s+len.
          if (s + len === n || buf[s + len] === 10) {
            let eq = true;
            if (len > 64) {
              for (let j = 0; j + 4 < len; j += 4) {
                if (dv.getUint32(s + j, true) !== dv.getUint32(pos + j, true)) {
                  eq = false; break;
                }
              }
              if (eq && dv.getUint32(s + len - 4, true) !==
                        dv.getUint32(pos + len - 4, true)) eq = false;
            } else if (len >= 8) {
              for (let j = 0; j + 8 < len; j += 8) {
                const f = dv.getFloat64(s + j, true);
                if (f !== dv.getFloat64(pos + j, true) || f === 0) {
                  for (let b = 0; b < 8; b++) {
                    if (buf[s + j + b] !== buf[pos + j + b]) { eq = false; break; }
                  }
                  if (!eq) break;
                }
              }
              if (eq) {
                const j = len - 8;
                const f = dv.getFloat64(s + j, true);
                if (f !== dv.getFloat64(pos + j, true) || f === 0) {
                  for (let b = 0; b < 8; b++) {
                    if (buf[s + j + b] !== buf[pos + j + b]) { eq = false; break; }
                  }
                }
              }
            } else if (len >= 4) {
              if (dv.getUint32(s, true) !== dv.getUint32(pos, true) ||
                  dv.getUint32(s + len - 4, true) !==
                  dv.getUint32(pos + len - 4, true)) eq = false;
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
        slot = (slot + ++st) & mask;
      }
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
    for (let i = 0; i < m; i++) {
      const d = buf[aStart + i] - buf[bStart + i];
      if (d !== 0) return d;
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
  if (mode === 1 && repeats.length < 10) {
    for (let i = 0; i < singleCount; i++) {
      const p = singlePos[i];
      let isRep = false;
      for (let r = 0; r < repeatFirst.length; r++) if (repeatFirst[r] === p) { isRep = true; break; }
      if (!isRep) consider(1, p, singleLen[i]);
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
