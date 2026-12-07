import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const identityBffClients = new Set(["apps/web/src/components/auth-panel.tsx", "apps/web/src/components/account-details.tsx",
  // M3 composition editor (ADR-0018): same-origin calls to the app's own /api/v1/compositions BFF only; CSP connect-src 'self'.
  "apps/web/src/components/editor/editor.tsx", "apps/web/src/components/editor/review.tsx",
  // M6a SM8 (granted by Root, 2026-12-06): the mock Studio's one client script. Same-origin /api/v1/studio/* only, through its endpoint() guard;
  // apps/web/tests/studio-wire.test.ts fails if the file calls any other origin or path or a second transport. CSP connect-src 'self' is unchanged.
  "apps/web/src/studio/screens/sim-controls.tsx",
  // M8a SA11 (granted by Root, 2026-12-06 21:18Z): the customer support client. Same-origin /api/auth/csrf and /api/v1/support/* only, through its
  // request() path guard; apps/web/tests/support-ui.test.ts fails on any other origin, path or transport. (Kept above the commerce entries: another test pins the list's last item.)
  "apps/web/src/support/ui/support-client.ts",
  // Payments P5b-1 (ADR-0029; founder go 2026-12-06 19:13Z): same-origin /api/v1/commerce/carts/* BFF and /api/auth/csrf only, targets
  // pinned by apps/web/tests/commerce-payment.test.ts; CSP connect-src 'self'.
  "apps/web/src/lib/commerce/checkout-client.ts",
  // M4 S11b-2 (granted by Root, 2026-12-06 18:35Z): the commerce cart client. Same-origin /api/auth/csrf and /api/v1/commerce/carts* only,
  // through its request() path guard; apps/web/tests/commerce-cart-client.test.ts fails on any other origin, path or transport.
  "apps/web/src/lib/commerce/cart-client.ts"]);
export function inspectSource(file, text) {
  file = file.replaceAll("\\", "/");
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b/.test(text)) throw new Error(`Possible credential in ${file}`);
  if (/\.(?:ts|tsx)$/.test(file) && /dangerouslySetInnerHTML|\beval\s*\(|localStorage/.test(text)) throw new Error(`Unexpected unsafe surface in ${file}`);
  // Reviewed M1b account and M3 editor boundaries call the app BFF. Every other source retains M0's fetch prohibition.
  if (/\.(?:ts|tsx)$/.test(file) && /fetch\s*\(/.test(text) && !identityBffClients.has(file)) throw new Error(`Unexpected integration surface in ${file}`);
  if (text.startsWith('"use client"') && /@vynvori\/shared\/server|process\.env|server-only/.test(text)) throw new Error(`Server import in client boundary: ${file}`);
}
async function walk(folder) {
  const files = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (["node_modules", ".next"].includes(entry.name)) continue;
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await walk(file));
    else if (/\.(?:ts|tsx|mjs|json|yml|md)$/.test(entry.name)) files.push(file);
  }
  return files;
}
async function main() {
const files = [...await walk(path.join(root, "apps/web")), ...await walk(path.join(root, "packages/shared")), ...await walk(path.join(root, ".github"))];
for (const file of files) {
  const text = await fs.readFile(file, "utf8");
  inspectSource(path.relative(root, file), text);
}
const publicModule = await fs.readFile(path.join(root, "packages/shared/src/public.ts"), "utf8");
if (/process\.env/.test(publicModule)) throw new Error("Public config reads server environment.");
console.log(`PASS ${files.length} source/config files: credential/injection/client-environment checks; BFF fetch permitted only in the two M1b account and two M3 editor components. Smoke check only; not a comprehensive secret/security audit.`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
