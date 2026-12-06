"use strict";
// Entry: the grader puts one file in /input and expects the answer in
// /output with the same id (stdin is closed, stdout is not read).
// Small inputs are counted inline (latin1 is a byte bijection, so string
// order is byte order); large inputs lazy-load the raw-buffer core so
// small cases never pay its parse cost.
const fs = require("fs");
const SMALL_LIMIT = 16384;
const name = fs.readdirSync("/input")[0];
const buf = fs.readFileSync("/input/" + name);
let out;
if (buf.length > SMALL_LIMIT) {
  out = require("./core.cjs")(buf);
} else if (buf.length !== 0) {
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
} else {
  out = Buffer.alloc(0);
}
fs.writeFileSync("/output/" + name.slice(0, -2) + "out", out);
