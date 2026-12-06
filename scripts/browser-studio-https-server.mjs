// M6a SM8: the mock Studio's server for the browser jobs, over TLS (coordinator ruling C of 2026-12-06). WebKit does not store Secure `__Host-` cookies over
// http://localhost, so the browser reaches the mock as https://localhost:PORT. This starts the SAME production build of apps/web with Next.js's own server
// (`next start` has no TLS option) inside an https server: Next.js then sees an encrypted connection and reports the request origin as https://localhost:PORT,
// which is exactly the origin the browser sends, so the mock's mutation guard is neither relaxed nor bypassed.
//
// It is started only by scripts/browser-studio-scenarios.mjs, with M6A_STUDIO_MOCK=true in THIS process's environment only (Q3) and a throwaway self-signed
// certificate that scripts/browser-studio-scenarios.mjs made in a temporary directory outside the checkout (never committed). It listens on 127.0.0.1 only,
// refuses to run without its three arguments, and changes no product code, flag, policy or CSP.
import fs from "node:fs";
import os from "node:os";
import https from "node:https";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "apps/web");
const [portText, keyPath, certPath] = process.argv.slice(2);
const port = Number(portText);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !keyPath || !certPath) throw new Error("usage: browser-studio-https-server.mjs <port 1024-65535> <key.pem> <cert.pem>");
if (process.env.M6A_STUDIO_MOCK !== "true") throw new Error("This server exists only for the mock Studio: M6A_STUDIO_MOCK=true must be set on this process.");
const tmp = fs.realpathSync(os.tmpdir());
for (const file of [keyPath, certPath]) if (!fs.realpathSync(file).startsWith(tmp + path.sep) || fs.realpathSync(file).startsWith(root + path.sep)) throw new Error("The throwaway certificate must live in a temporary directory outside the checkout.");

const require = createRequire(path.join(app, "package.json"));
const next = require("next");
const server = next({ dev: false, dir: app, hostname: "localhost", port });
await server.prepare();
const handle = server.getRequestHandler();
const listener = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (request, response) => { void handle(request, response); });
listener.listen(port, "127.0.0.1", () => console.log(`Studio mock over TLS on https://localhost:${port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { listener.close(); process.exit(0); });
