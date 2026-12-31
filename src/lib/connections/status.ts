/** What Settings → Connections is told of a service (TASK-3709). No imports: the page and the server both read it. */

export type ConnectionState = "none" | "waiting" | "connected" | "expired";

/** Why a sign-in did not end in a connection; the page has a sentence for each. */
export const SIGN_IN_PROBLEMS = ["declined", "code_expired", "admin_needed", "blocked", "app_setup", "unsupported_address", "no_answer", "failed"] as const;
export type SignInProblem = (typeof SIGN_IN_PROBLEMS)[number];
/** Its sentence's text key: `code_expired` is `set.connections.problem.codeExpired`. */
export const problemText = (problem: SignInProblem) => `set.connections.problem.${problem.replace(/_(\w)/g, (_all, letter: string) => letter.toUpperCase())}`;

export interface ConnectionStatus {
  /** The box has this service's client id. */
  configured: boolean;
  /** `expired`: the service refused the kept sign-in, and only the owner can make a new one. */
  state: ConnectionState;
  account: string | null;
  /** Microsoft, while `waiting` at an address the relay cannot send a browser back to: what the owner types on Microsoft's own page. */
  code?: { userCode: string; url: string; expiresAt: number; everyMs: number };
}
