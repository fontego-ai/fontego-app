// How long sessions last, by kind. Each has two limits: unused (the clock restarts every time the session is used) and
// at most (from the moment it was opened, used or not). Only the server's admin decides them; clients only show them.
// They are instance settings (settings/), read on every check, so a change applies at once.

export interface SessionPolicy {
  idleDays: number;
  maxDays: number;
}

export interface SessionPolicies {
  web: SessionPolicy;
  cli: SessionPolicy;
}

export interface PolicySource {
  current(): SessionPolicies;
}
