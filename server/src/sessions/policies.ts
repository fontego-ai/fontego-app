// How long sessions last, by kind. Each has two limits: unused (the clock restarts every time the session is used) and
// at most (from the moment it was opened, used or not). Only the server's admin decides them; clients only show them.
// Today they come from the config (config.ts); settings an admin changes while the server runs would be one more
// PolicySource.

export interface SessionPolicy {
  idleDays: number;
  maxDays: number;
}

export interface SessionPolicies {
  web: SessionPolicy;
  cli: SessionPolicy;
}

/** Decided by the project's owner on 2026-11-16: the web and the CLI, 30 days unused and 90 at most. */
export const DEFAULT_POLICIES: SessionPolicies = { web: { idleDays: 30, maxDays: 90 }, cli: { idleDays: 30, maxDays: 90 } };

export interface PolicySource {
  readonly kind: string;
  current(): SessionPolicies;
}

export class ConfigPolicies implements PolicySource {
  readonly kind = "config";

  constructor(private readonly policies: SessionPolicies) {}

  current(): SessionPolicies {
    return this.policies;
  }
}
