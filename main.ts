// Trampoline: keep this file tiny so small cases parse almost nothing;
// run.cjs does file IO and lazy-loads the core only for large inputs.
require("./run.cjs");
