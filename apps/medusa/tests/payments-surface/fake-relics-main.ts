// Payments P5a/P6 harness helper: runs the P3 fake relics as its own process for the Medusa probe copy. SYNTHETIC only.
// Prints one "FAKE_RELICS <json>" line with its URL and a loopback control URL, then answers until it is stopped. The control
// server (P6) lets a probe in another process inject a fault and read call counts and hold states; it serves 127.0.0.1 only.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { FakeRelics, SYNTHETIC_ACCOUNT, SYNTHETIC_CLIENT_ID, SYNTHETIC_CLIENT_SECRET, type FakeOperation, type Fault } from "../ctokens/fake-relics";

void (async () => {
  const relics = await new FakeRelics().start();
  const control = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/fault") {
        const { operation, fault } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { operation: FakeOperation; fault: Fault };
        relics.inject(operation, fault);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET" && req.url === "/state") {
        const calls = Object.fromEntries((["authorize", "capture", "reversal", "refund"] as const).map(operation => [operation, relics.calls(operation)]));
        const holds = Object.fromEntries([...relics.reservations.values()].map(row => [row.merchantReference, row.status]));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ calls, holds, balance: relics.balances.get(SYNTHETIC_ACCOUNT) }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => control.listen(0, "127.0.0.1", resolve));
  const controlUrl = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  console.log(`FAKE_RELICS ${JSON.stringify({ url: relics.url, controlUrl, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, account: SYNTHETIC_ACCOUNT })}`);
  const stop = async () => { control.close(); await relics.stop(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
})();
