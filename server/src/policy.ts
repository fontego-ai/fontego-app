// Content rules that hold for any kind of content. Nothing here knows about agents, AGENTS.md or skills:
// conventions belong to each workspace, not to the server.

import { looksLikeText } from "@fontego/core";

export interface Policy {
  /** Largest file accepted in a change set, in bytes */
  maxFileBytes: number;
  /** Reject files that look like secrets (.env files, private keys, well-known token formats) */
  blockSecrets: boolean;
}

export const DEFAULT_POLICY: Policy = { maxFileBytes: 20 * 1024 * 1024, blockSecrets: true };

export interface PolicyViolation {
  code: string;
  message: string;
  hint?: string;
}

/** Well-known secret formats, with what each is (conversations/redact.ts takes them out of conversations). */
export const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY( BLOCK)?-----/, "a private key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, "a GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/, "a GitLab token"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, "an Anthropic API key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bxkeysib-[a-f0-9]{20,}/, "a Brevo API key"],
  [/\bfontego_pat_[A-Za-z0-9_-]{43}/, "a Fontego token"],
  [/\bfontego_mcp_rt_[A-Za-z0-9_-]{43}/, "a Fontego app's refresh token"],
  [/\bfontego_mcp_at_[A-Za-z0-9_-]{43}/, "a Fontego app's access token"],
  [/\bfontego_rt_[A-Za-z0-9_-]{43}/, "a Fontego session's refresh token"],
  [/\bfontego_at_[A-Za-z0-9_-]{43}/, "a Fontego session's access token"],
  [/\bfontego_ws_[A-Za-z0-9_-]{43}/, "a Fontego browser session"],
];

function isEnvFile(path: string): boolean {
  // Whatever its case: on macOS and Windows .ENV is the same file as .env
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (name === ".env") return true;
  if (!name.startsWith(".env.")) return false;
  return !/\.(example|sample|template|dist)$/.test(name);
}

export function checkFile(path: string, bytes: Uint8Array, policy: Policy): PolicyViolation | null {
  if (bytes.length > policy.maxFileBytes) {
    return {
      code: "file_too_large",
      message: `${path} is ${bytes.length} bytes; the limit is ${policy.maxFileBytes}.`,
      hint: "Keep large binaries out of the workspace, or ask the server admin to raise maxFileBytes.",
    };
  }
  if (!policy.blockSecrets) return null;
  if (isEnvFile(path)) {
    return {
      code: "secret_file",
      message: `${path} looks like an environment file with secrets.`,
      hint: "Secrets don't belong in a shared workspace. Commit a .env.example without values instead.",
    };
  }
  if (looksLikeText(bytes)) {
    const text = new TextDecoder().decode(bytes);
    for (const [re, what] of SECRET_PATTERNS) {
      if (re.test(text)) {
        return {
          code: "secret_content",
          message: `${path} seems to contain ${what}.`,
          hint: "Remove the secret and use a placeholder; secrets must not be shared through a workspace.",
        };
      }
    }
  }
  return null;
}
