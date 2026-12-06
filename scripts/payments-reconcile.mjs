// Payments P6 (ADR-0029 D10): operator command for one payments reconciliation pass on the commerce sandbox Medusa.
//   node scripts/payments-reconcile.mjs --mode report|apply --since <ISO UTC> --min-age-seconds <n> --max-pages <n> --page-size <n> --refresh-seconds <n>
// Every option is required; none has a default. It signs in as a Medusa admin user (native emailpass auth): the email comes
// from PAYMENTS_OPERATOR_EMAIL and the password from standard input only (a hidden prompt on a terminal), never from an
// environment variable or an argument. The Medusa origin is M1B_MEDUSA_ORIGIN (https, or http on 127.0.0.1). It prints the
// pass report (codes and ids, no money amount, key or token). Exit 0 when the pass completed, 2 when it was partial or refused,
// 1 on a usage or configuration error. It retries nothing: the operator or a schedule decides when the next pass runs.
import { parseArgs } from "node:util";

const usage = "usage: payments-reconcile.mjs --mode report|apply --since <ISO UTC> --min-age-seconds <n> --max-pages <n> --page-size <n> --refresh-seconds <n> (password on stdin)";
const REQUEST_TIMEOUT_MS = 120_000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

export const whole = (value, max) => (typeof value === "string" && /^[1-9][0-9]{0,6}$/.test(value) && Number(value) <= max ? Number(value) : undefined);

/** The Medusa origin: https anywhere, or plain http only on 127.0.0.1. Nothing else (no path, credentials or query). */
export function medusaOrigin(env) {
  let url;
  try { url = new URL(env.M1B_MEDUSA_ORIGIN ?? ""); } catch { return undefined; }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
  return ok && url.origin === env.M1B_MEDUSA_ORIGIN ? url.origin : undefined;
}

/** Reads the password from stdin: one line. On a terminal it prompts on stderr with echo off. */
export async function readPassword(stdin = process.stdin, stderr = process.stderr) {
  const tty = stdin.isTTY === true && typeof stdin.setRawMode === "function";
  if (tty) { stderr.write("Medusa operator password: "); stdin.setRawMode(true); }
  stdin.setEncoding?.("utf8");
  try {
    return await new Promise((resolve, reject) => {
      let text = "";
      const done = (value) => { stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", reject); stdin.pause?.(); resolve(value); };
      const onData = (chunk) => {
        for (const char of String(chunk)) {
          if (char === "\u0003") { done(""); return; }
          if (char === "\n" || char === "\r") { done(text); return; }
          if (char === "\u007f" || char === "\b") text = text.slice(0, -1);
          else if (char >= " ") text += char; // control characters (arrow-key escapes included) are never part of the password
          if (text.length > 1024) { done(""); return; }
        }
      };
      const onEnd = () => done(text);
      stdin.on("data", onData); stdin.once("end", onEnd); stdin.once("error", reject);
      stdin.resume?.();
    });
  } finally { if (tty) { stdin.setRawMode(false); stderr.write("\n"); } }
}

/** Signs in and makes one admin call. Answers `{ status, body }`; never returns or prints the token. */
export async function adminCall({ origin, email, password, path, body, fetchImpl = globalThis.fetch }) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const login = await fetchImpl(`${origin}/auth/user/emailpass`, { method: "POST", redirect: "error", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  if (!login.ok) return { status: login.status, body: { code: "SIGN_IN_FAILED" } };
  const { token } = await login.json().catch(() => ({}));
  if (typeof token !== "string" || token.length === 0) return { status: 502, body: { code: "SIGN_IN_FAILED" } };
  const answer = await fetchImpl(`${origin}${path}`, { method: "POST", redirect: "error", signal, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: answer.status, body: await answer.json().catch(() => ({ code: "UNREADABLE_ANSWER" })) };
}

/** Origin, email and password, or a reason it cannot run. The password is read only once everything else is valid. */
export async function operator(env, read = readPassword) {
  const origin = medusaOrigin(env), email = env.PAYMENTS_OPERATOR_EMAIL;
  if (!origin || typeof email !== "string" || !EMAIL.test(email)) return { error: "not configured (M1B_MEDUSA_ORIGIN or PAYMENTS_OPERATOR_EMAIL unset or invalid)" };
  const password = await read();
  if (!password) return { error: "no password on stdin" };
  return { origin, email, password };
}

export async function main(argv, env, { read = readPassword, fetchImpl = globalThis.fetch, out = console.log, err = console.error } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: {
      mode: { type: "string" }, since: { type: "string" }, "min-age-seconds": { type: "string" }, "max-pages": { type: "string" }, "page-size": { type: "string" }, "refresh-seconds": { type: "string" } } }));
  } catch { err(usage); return 1; }
  const body = { mode: values.mode, since: values.since, minAgeSeconds: whole(values["min-age-seconds"], 604_800), maxPages: whole(values["max-pages"], 100), pageSize: whole(values["page-size"], 500), refreshSeconds: whole(values["refresh-seconds"], 2_592_000) };
  if (!["report", "apply"].includes(body.mode) || typeof body.since !== "string" || body.minAgeSeconds === undefined || body.maxPages === undefined || body.pageSize === undefined || body.refreshSeconds === undefined) { err(usage); return 1; }
  const who = await operator(env, read);
  if (who.error) { err(`payments reconcile: ${who.error}`); return 1; }
  let answer;
  try { answer = await adminCall({ ...who, path: "/admin/vynvori/payments/reconcile", body, fetchImpl }); }
  catch { err("payments reconcile: Medusa unreachable"); return 2; }
  out(JSON.stringify({ httpStatus: answer.status, ...answer.body }));
  return answer.status === 200 && answer.body?.status === "completed" ? 0 : 2;
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2), process.env).then(code => { process.exitCode = code; });
