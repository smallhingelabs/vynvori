// Shared helpers for the S1 probes. A probe prints one "PROBE <name> <json>" line per executed fact and asserts it,
// so a change in Medusa's behaviour fails the harness instead of silently invalidating the M4 ADR.
const settle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
function fact(name, value) { console.log(`PROBE ${name} ${JSON.stringify(value)}`); return value; }
function expectError(promise, pattern, name) {
  return promise.then(
    () => { throw new Error(`${name}: expected a failure matching ${pattern}`); },
    error => { if (!pattern.test(String(error?.message))) throw error; return fact(name, { failed: true, message: String(error.message).slice(0, 140) }); });
}
module.exports = { settle, fact, expectError };
