// Payments P5a harness helper: runs the P3 fake relics as its own process for the Medusa probe copy. SYNTHETIC only.
// Prints one "FAKE_RELICS <json>" line with its URL, then answers until it is stopped.
import { FakeRelics, SYNTHETIC_ACCOUNT, SYNTHETIC_CLIENT_ID, SYNTHETIC_CLIENT_SECRET } from "../ctokens/fake-relics";

void (async () => {
  const relics = await new FakeRelics().start();
  console.log(`FAKE_RELICS ${JSON.stringify({ url: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, account: SYNTHETIC_ACCOUNT })}`);
  const stop = async () => { await relics.stop(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
})();
