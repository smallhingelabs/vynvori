import { activeBrand } from "@/brands";
import { AuthPanel } from "@/components/auth-panel";
import { LinkButton } from "@/components/link-button";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { getServerConfig } from "@vynvori/shared/server";
export const metadata = privatePageMetadata("Account");
export const dynamic = "force-dynamic";
export default function Account() {
  if (!getServerConfig().features["identity.central_sso"]) return <AccountPreview />;
  return <section className="atelier unavailable"><p className="eyebrow">{activeBrand().name.toUpperCase()} / YOUR ACCOUNT</p><h1>YOUR ACCOUNT.</h1><AuthPanel brandName={activeBrand().name} /></section>;
}

// The five entry kinds of the credit ledger (ledger_entries.entry_kind). Explained here; no balance or rows exist without sign-in.
const ENTRY_KINDS = [
  ["grant", "Credits added to your balance, for example from a package you bought."],
  ["reserve", "Credits set aside before a Studio run starts. Nothing is spent yet."],
  ["settle", "The run finished, so the reserved credits are spent."],
  ["release", "The run did not happen, so the reserved credits come back."],
  ["hold", "We could not tell whether a run finished. Nothing is retried on its own; a person checks it before anything is charged."],
] as const;

function AccountPreview() {
  return <section className="acct-page">
    <div className="acct-head">
      <p className="meta">Account · preview</p>
      <h1 className="display d2">ACCOUNT,<br />{" "}COMING LATER.</h1>
      <p className="lede">Sign-in and account services are unavailable. No customer session, saved project or credit balance is connected.</p>
    </div>
    <div className="acct-grid">
      <section className="acct-ledger" aria-labelledby="acct-ledger">
        <div className="acct-ledger-top"><h2 className="meta" id="acct-ledger">Credit ledger</h2><p className="meta">Balance <span className="slot">[ after sign-in ]<span className="sr-only"> not available</span></span></p></div>
        <div className="acct-table-wrap">
          <table className="acct-table">
            <caption className="sr-only">Credit ledger entries. Empty until you sign in.</caption>
            <thead><tr><th scope="col">When</th><th scope="col">Entry</th><th scope="col">What</th><th scope="col">Credits</th></tr></thead>
            <tbody><tr><td colSpan={4} className="acct-empty">No entries. The ledger opens with sign-in.</td></tr></tbody>
          </table>
        </div>
        <h3 className="meta acct-sub">What each entry means</h3>
        <dl className="acct-kinds">{ENTRY_KINDS.map(([kind, text]) => <div key={kind}><dt><span className="acct-kind">{kind}</span></dt><dd>{text}</dd></div>)}</dl>
      </section>
      <aside className="acct-settings" aria-labelledby="acct-settings">
        <h2 className="meta" id="acct-settings">Settings</h2>
        <ul className="acct-list">
          <li><span>Sign-in</span><span className="meta">Coming later</span></li>
          <li><span>Saved designs and proofs</span><span className="meta">Coming later</span></li>
          <li><span>Orders</span><span className="meta">Coming later</span></li>
          <li><span>Downloads of your art</span><span className="meta">Coming later</span></li>
        </ul>
        <p className="meta acct-note">You can design without an account. In this preview, nothing is saved or stored.</p>
        <LinkButton href="/customize" outline>Start designing</LinkButton>
      </aside>
    </div>
  </section>;
}
