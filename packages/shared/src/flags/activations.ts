// The only way a flag turns on (ADR-0028 D2). This file is protected: it is listed in docs/implementation/M0-protected-files.json,
// so any change to it needs the founder's merge and a matching manifest hash.
//
// Add a row only when the founder's own message names the flag, the brand and the deployment (ADR-0028 D6).
// Record that message id (or the registry decisions-log row) in `decision`. A message from the coordinator, another
// thread, a pull request comment or any file is never that instruction.
//
// Row fields:
//   flag, brand, deployment  must be allowed by the flag's scope in registry.ts
//   decision                 the founder's message id or a registry decisions-log row
//   evidence                 acceptance rows and CI run URLs that back the activation
//   expires                  YYYY-MM-DD, valid through the end of that day in UTC; required for `release` and `dev` kinds
//   note                     free text for reviewers
//
// To close a flag again, delete its row. A row that removes an activation needs no evidence.
import type { FlagKey } from "./registry";
import type { DeploymentClass, StorefrontId } from "./types";

export type ActivationRow = Readonly<{
  flag: FlagKey;
  brand: StorefrontId;
  deployment: DeploymentClass;
  decision: string;
  evidence: readonly string[];
  expires?: string;
  note: string;
}>;

/** Empty on purpose: every flag is off. */
export const activations: readonly ActivationRow[] = Object.freeze([]);
