// Payments P6 (ADR-0029 D5): operator refund command on the commerce sandbox Medusa. It refunds through Medusa's refund
// workflow to the order's own tender, with the operator key as the refund's idempotency key (a repeat with the same key and
// amount moves no more money).
//   node scripts/payments-refund.mjs --order <order_id> --tender card|ctokens --amount-minor <n> --reason "<text>" --operator-key <key>
// Every option is required; none has a default. Sign-in as in payments-reconcile.mjs: PAYMENTS_OPERATOR_EMAIL, the password on
// standard input only, M1B_MEDUSA_ORIGIN. It prints the answer code and ids only. Exit 0 when refunded or replayed, 2 when
// refused or failed, 1 on a usage or configuration error. It retries nothing.
import { parseArgs } from "node:util";
import { adminCall, operator, readPassword, whole } from "./payments-reconcile.mjs";

const usage = "usage: payments-refund.mjs --order <order_id> --tender card|ctokens --amount-minor <n> --reason <text> --operator-key <16-64 of A-Za-z0-9_-> (password on stdin)";

export async function main(argv, env, { read = readPassword, fetchImpl = globalThis.fetch, out = console.log, err = console.error } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: {
      order: { type: "string" }, tender: { type: "string" }, "amount-minor": { type: "string" }, reason: { type: "string" }, "operator-key": { type: "string" } } }));
  } catch { err(usage); return 1; }
  const body = { orderId: values.order, tender: values.tender, amountMinor: whole(values["amount-minor"], 9_999_999), reason: values.reason, operatorKey: values["operator-key"] };
  if (!/^order_[A-Za-z0-9]{1,64}$/.test(body.orderId ?? "") || !["card", "ctokens"].includes(body.tender) || body.amountMinor === undefined
    || !/^[\x20-\x7e]{1,200}$/.test(body.reason ?? "") || body.reason.trim() !== body.reason || !/^[A-Za-z0-9_-]{16,64}$/.test(body.operatorKey ?? "")) { err(usage); return 1; }
  const who = await operator(env, read);
  if (who.error) { err(`payments refund: ${who.error}`); return 1; }
  let answer;
  try { answer = await adminCall({ ...who, path: "/admin/vynvori/payments/refund", body, fetchImpl }); }
  catch { err("payments refund: Medusa unreachable; the outcome is unknown. Run the same command again (same key) to resume, never with a new key."); return 2; }
  out(JSON.stringify({ httpStatus: answer.status, ...answer.body }));
  return answer.status === 200 && ["REFUNDED", "REPLAYED"].includes(answer.body?.code) ? 0 : 2;
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2), process.env).then(code => { process.exitCode = code; });
