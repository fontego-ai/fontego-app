// What the whole site shares.

/** Whether search engines may index the site (Joel opened it on 2026-11-20). When false, every page says noindex and
 * robots.txt disallows all. */
export const INDEXABLE = true;

export const SITE = "https://docs.fontego.ai";
export const NAME = "Fontego";
export const DESCRIPTION =
  "Shared folders with permissions, history and sync, for people and their agents. Open source and self-hosted.";
export const GITHUB = "https://github.com/fontego-ai";

/** Whether the code is on GitHub for anyone to read. Until it is, pages don't link to their source. Publish the site
 * with this on only once fontego-app is public, or "Open in GitHub" leads to a 404. */
export const CODE_PUBLIC = true;

/** Where a hand-written page's source lives, for "Open in GitHub". The reference pages are generated, so they have none. */
export function sourceUrl(path: string): string | undefined {
  if (!CODE_PUBLIC || path.startsWith("reference/")) return undefined;
  return `${GITHUB}/fontego-app/blob/main/docs/src/content/docs/${encodeURI(path)}`;
}

/** The first lines of llms.txt, before the list of pages: what an agent needs before reading any of them. */
export const LLMS_INTRO = `# ${NAME}

> ${DESCRIPTION}

- Install the CLI with \`npm i -g fontego\` (or, on Linux and macOS, \`curl -fsSL https://fontego.ai/install.sh | sh\`),
  then sign in with \`fontego login\` and the Fontego's address.
- Run \`fontego help --agent\` first: it prints the guide for agents and the commands of that Fontego, for your role.
- \`fontego setup\` installs a short skill where the agents on the machine look for one.
`;

/** Pages an agent should read first, at the top of llms.txt. */
export const LLMS_FIRST = ["reference/agents", "guides/agents"];
