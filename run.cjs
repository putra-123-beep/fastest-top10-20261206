"use strict";
// Entry: the grader puts one file in /input and expects the answer in
// /output with the same id (stdin is closed, stdout is not read).
// Tiny inputs are counted by linear search over distinct lines (no
// string/Map/sort allocations); small inputs inline via latin1 (a byte
// bijection, so string order is byte order); large inputs lazy-load
// the raw-buffer core so small cases never pay its parse cost.
const fs = require("fs");
const SMALL_LIMIT = 131072;
const TINY_LIMIT = 1024;
const name = fs.readdirSync("/input")[0];
const buf = fs.readFileSync("/input/" + name);
let out;
if (buf.length > SMALL_LIMIT) {
  // Fresh-process CPU is mostly JIT: Maglev's compile cost outweighs
  // its gain on these one-shot runs, so skip that tier.
  try { require("v8").setFlagsFromString("--no-maglev"); } catch (e) {}
  out = require("./core.cjs")(buf);
} else if (buf.length > TINY_LIMIT) {
  const counts = new Map();
  for (const line of buf.toString("latin1").split("\n")) {
    if (line) counts.set(line, (counts.get(line) || 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 10);
  out = Buffer.from(
    top.map(([line, c]) => c + " " + line).join("\n") +
      (top.length ? "\n" : ""), "latin1");
} else if (buf.length !== 0) {
  const n = buf.length;
  const seen = []; // [start, len, count]
  let pos = 0;
  while (pos < n) {
    let end = buf.indexOf(10, pos);
    if (end === -1) end = n;
    const len = end - pos;
    if (len !== 0) {
      let hit = null;
      for (const e of seen) {
        if (e[1] !== len) continue;
        let eq = true;
        for (let j = 0; j < len; j++) {
          if (buf[e[0] + j] !== buf[pos + j]) { eq = false; break; }
        }
        if (eq) { hit = e; break; }
      }
      if (hit) hit[2]++;
      else seen.push([pos, len, 1]);
    }
    pos = end + 1;
  }
  seen.sort((a, b) => {
    if (b[2] !== a[2]) return b[2] - a[2];
    const m = a[1] < b[1] ? a[1] : b[1];
    for (let j = 0; j < m; j++) {
      const d = buf[a[0] + j] - buf[b[0] + j];
      if (d !== 0) return d;
    }
    return a[1] - b[1];
  });
  const parts = [];
  for (const [start, len, count] of seen.slice(0, 10)) {
    parts.push(Buffer.from(count + " ", "latin1"),
               buf.subarray(start, start + len),
               Buffer.from("\n", "latin1"));
  }
  out = parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
} else {
  out = Buffer.alloc(0);
}
fs.writeFileSync("/output/" + name.slice(0, -2) + "out", out);
