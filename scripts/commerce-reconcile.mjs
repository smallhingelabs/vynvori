// M4 S9 pull reconciler, operator command (ADR-0030 D8: push accelerates, pull guarantees). One bounded pass per run:
//   node --conditions=react-server --import tsx scripts/commerce-reconcile.mjs --stream <name> --lease-seconds <n> --max-pages <n>
// Every option is required; none has a default. The page size is the deployment's M4_RECONCILE_PAGE_SIZE. It uses the website's
// own commerce configuration (the same D14 gate, keys and database) and refuses to start while any of it is missing. It prints
// the pass status and outcome counts only: never an order id, an amount, a key or an environment value. Exit 0 when the pass
// completed, 2 when it stopped early (busy, Medusa unavailable, page limit, ...), 1 on a configuration or usage error.
// It retries nothing: the operator or a schedule decides when the next pass runs.
import { parseArgs } from "node:util";

const usage = "usage: commerce-reconcile.mjs --stream <name> --lease-seconds <1-3600> --max-pages <1-1000>";
const whole = (value, max) => (typeof value === "string" && /^[1-9][0-9]{0,6}$/.test(value) && Number(value) <= max ? Number(value) : undefined);

export async function main(argv, env, load = () => import("../apps/web/src/server/commerce-events-runtime.ts"), loadCore = () => import("../packages/commerce/src/commerce-reconcile.ts")) {
  let values;
  try { ({ values } = parseArgs({ args: argv, options: { stream: { type: "string" }, "lease-seconds": { type: "string" }, "max-pages": { type: "string" } }, strict: true })); }
  catch { console.error(usage); return 1; }
  const stream = values.stream, leaseSeconds = whole(values["lease-seconds"], 3600), maxPages = whole(values["max-pages"], 1000);
  if (typeof stream !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(stream) || leaseSeconds === undefined || maxPages === undefined) { console.error(usage); return 1; }
  const runtime = await load(), core = await loadCore();
  let setup;
  try { setup = runtime.commerceEventsSetup(env); } catch { setup = null; }
  if (!setup || setup.pageSize === undefined) { console.error("commerce reconcile: not configured (gate closed or a required value is unset)"); return 1; }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try {
    const report = await core.reconcileOnce(runtime.reconcileDeps(setup), { stream, leaseSeconds, pageSize: setup.pageSize, maxPages, signal: controller.signal });
    console.log(JSON.stringify({ status: report.status, rechecked: report.rechecked, ordersSeen: report.ordersSeen, outcomes: report.outcomes }));
    return report.status === "completed" ? 0 : 2;
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2), process.env);
