// The opaque mock session capability of the M6a Studio (ADR-0026 D2, constraint 8 of M6a-Plan; step SM3a).
//
// A session is a random, unsigned, HttpOnly capability in its own cookie. No secret or key exists: the server keeps a registry of the
// capabilities it minted (by SHA-256 digest, never the raw value) and accepts nothing else, so a value a client invents is simply unknown.
// The registry maps a capability to a server-chosen `ownerKey` (random, separate from the capability, so a stored record key never holds a
// cookie value), the simulated sign-in state, the storefront the session was minted under and the scenario fixed when it started.
//
// Simulated identity only. This module never reads a verified session, a guest composition capability or any other cookie, never calls the
// identity runtime and never writes a profile. Its cookie names and its CSRF header are its own; the real session cookie, the real CSRF pair
// and the editor's guest capability are never read here, and no non-mock code reads the names below (tests/studio-session.test.ts checks
// both directions).
//
// The only randomness in the mock lives here (the isolation test exempts studio/server and nothing else). State is per process: the mock
// stays off every deployment (F10 of the plan, ADR-0026 D0).
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { isStorefrontId, OWNER_KEY_PATTERN } from "../scope";
import { SCENARIOS } from "../fixtures/scenarios";

export const STUDIO_MOCK_COOKIES = Object.freeze({ session: "__Host-vynvori_studio_mock", csrf: "__Host-vynvori_studio_mock_csrf" });
export const STUDIO_MOCK_CSRF_HEADER = "x-vynvori-studio-mock-csrf";
/** 32 random bytes in base64url: exactly 43 characters. The same shape the session capability and the CSRF token use. */
export const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type MockSession = Readonly<{ ownerKey: string; signedIn: boolean; scenarioId: string | null; storefrontId: string }>;
export type MintedSession = Readonly<{ capability: string; session: MockSession }>;

/** A fresh opaque value for a session capability or a CSRF token. */
export const newCapability = (): string => randomBytes(32).toString("base64url");
const newOwnerKey = (): string => `mo_${randomBytes(24).toString("base64url")}`;
const digestOf = (capability: string): string => createHash("sha256").update(`m6a-studio-mock-session\u0000${capability}`).digest("base64url");

export const isKnownScenarioId = (value: unknown): value is string => typeof value === "string" && SCENARIOS.some(scenario => scenario.id === value);

/**
 * The body of POST /api/v1/studio/config/session. `start` begins a fresh guest session (a new owner, so no earlier project is reachable from
 * it) and is the only place a scenario is chosen; the scenario is then fixed for the session's life. `sign_in` is the "Sign in (simulation)"
 * control: it keeps the owner (the guest brief stays the customer's, ST-03) and rotates the capability. `sign_out` ends the session.
 */
export const SessionActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), scenarioId: z.string().nullable() }).strict(),
  z.object({ action: z.literal("sign_in") }).strict(),
  z.object({ action: z.literal("sign_out") }).strict(),
]);
export type SessionAction = z.infer<typeof SessionActionSchema>;

export interface MockSessionRegistry {
  readonly storefrontId: string;
  /** Mint a new capability. `ownerKey` is given only when a sign-in rotates an existing session. */
  mint(input: Readonly<{ signedIn: boolean; scenarioId: string | null; ownerKey?: string }>): MintedSession;
  /** The session a presented capability names, or null. A malformed, unknown, revoked or other-storefront value is null. */
  resolve(capability: string | null): MockSession | null;
  /** Forget a capability. Unknown values are ignored. */
  revoke(capability: string | null): void;
}

export function createMockSessionRegistry(storefrontId: string): MockSessionRegistry {
  if (!isStorefrontId(storefrontId)) throw new Error("Invalid storefront id");
  const sessions = new Map<string, MockSession>();
  const registry: MockSessionRegistry = {
    storefrontId,
    mint({ signedIn, scenarioId, ownerKey }) {
      if (scenarioId !== null && !isKnownScenarioId(scenarioId)) throw new Error("Unknown scenario");
      const owner = ownerKey ?? newOwnerKey();
      if (!OWNER_KEY_PATTERN.test(owner)) throw new Error("Invalid owner key");
      const capability = newCapability(), session: MockSession = Object.freeze({ ownerKey: owner, signedIn, scenarioId, storefrontId });
      sessions.set(digestOf(capability), session);
      return Object.freeze({ capability, session });
    },
    resolve(capability) {
      if (capability === null || !CAPABILITY_PATTERN.test(capability)) return null;
      const found = sessions.get(digestOf(capability));
      return found && found.storefrontId === storefrontId ? found : null;
    },
    revoke(capability) {
      if (capability !== null && CAPABILITY_PATTERN.test(capability)) sessions.delete(digestOf(capability));
    },
  };
  return Object.freeze(registry);
}

/** `__Host-` cookie with the guest capability's attributes: host-only, Path=/, HttpOnly, Secure, SameSite=Strict. No Max-Age: it ends with the browser session, so no lifetime is invented. */
export const setCookieHeader = (name: string, value: string): string => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict`;
export const clearCookieHeader = (name: string): string => `${name}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
