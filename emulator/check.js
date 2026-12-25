// Runs the behaviour checks from the command line: node emulator/check.js [sketch.ino]
const fs = require('fs'), path = require('path'), E = require('./engine.js');
const file = process.argv[2] || path.join(__dirname, '..', 'Arduino_code.ino');
let program;
try { program = E.compile(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(e.message); process.exit(2); }
let failed = 0;
const warnings = new Set();
for (const c of E.CHECKS) {
  const r = E.runCheck(program, c);
  if (!r.pass) failed++;
  r.sim.warnings.forEach(w => warnings.add(w));
  console.log(`${r.pass ? 'pass' : 'FAIL'}  ${c.name}${r.why ? `: ${r.why}` : ''}`);
}
warnings.forEach(w => console.log(`warning: ${w}`));
console.log(`${E.CHECKS.length - failed} of ${E.CHECKS.length} passed`);
process.exit(failed ? 1 : 0);
