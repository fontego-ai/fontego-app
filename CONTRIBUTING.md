# Contributing to Fontego

Issues and pull requests are welcome. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). A
security flaw goes privately, never in an issue: see [SECURITY.md](SECURITY.md).

Fontego is written largely with AI coding agents, and contributions made with them are welcome on the same terms as
any other: you answer for what you send, you have read it, and its tests pass. How the project itself uses AI is in
[AI-DECLARATION.md](AI-DECLARATION.md).

## Setting it up

The server builds on `@fontego/core`, the API contract it shares with every client, which lives in
[fontego-cli](https://github.com/fontego-ai/fontego-cli). This repository reaches it through a link, `core` →
`../fontego-cli/core`, so clone both side by side and use the `main` of both. You need [Bun](https://bun.sh) 1.4.5, the
one `engines.bun` in `package.json` names, and git 2.38 or newer.

```sh
git clone https://github.com/fontego-ai/fontego-app.git
git clone https://github.com/fontego-ai/fontego-cli.git
(cd fontego-cli && bun install)
cd fontego-app && bun install
bun run typecheck
bun test
bunx playwright install chromium   # once
bun run test:browser               # the web app's tests, in a headless Chromium
```

`AGENTS.md` explains how the code is laid out and the rules it keeps. The ones a pull request runs into most:

- **Everything goes through the API** (`/v1`); the CLI, the MCP and the web app are its clients.
- **Anything the web app can do, the CLI can do too.** A new action in the web app comes with its command.
- **The server knows nothing of what workspaces hold:** agents, skills and instructions belong in templates and
  policies, never in its code.
- **A change people or agents can notice** comes with its guide in `docs/`; `bun test` checks that the guides only
  name commands, options, variables, routes and links that exist.
- **Code, API, commands and docs in English.**

Every pull request runs the typecheck, the tests and the web app's tests on GitHub (`.github/workflows/ci.yml`).

## The contributor agreement

Before your first contribution is merged, you accept the Fontego Contributor License Agreement ([CLA.md](CLA.md)).
A bot asks for it on your pull request: its check, `cla`, waits until everyone who wrote one of its commits has
accepted it, and its comment says who still has to. You accept it by posting this comment on the pull request, as you:

> I have read the Fontego Contributor License Agreement (CLA.md) and I accept it.

The bot records it (who, when, and on which pull request, on this repository's branch `cla-signatures`) and the check
passes. You only do it once, and it counts in every Fontego repository. The bot knows who wrote a commit by its email,
so that email must be one of your GitHub account's (Settings, Emails); if it isn't, the bot's comment says which
commits.

What it means for you:

- **Your contribution stays yours.** You give Fontego a license to use it; you don't give it away, and you can use it
  for anything else.
- **It lets Fontego move on.** Future versions can change license, and the project can pass to a company or a
  foundation, without asking every contributor again. Versions already released keep their license.

If you contribute as part of your job, make sure your employer allows it (section 4 of the agreement).

## License

What you contribute is published under this repository's license, the GNU Affero General Public License v3 (`LICENSE`).
