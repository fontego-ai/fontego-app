// "Use it on your computer": the commands to get a workspace as a folder that stays in sync, what to paste to an AI
// agent so it sets that up by itself, and the steps for a computer that has never used fontego.

import type { WorkspaceInfo } from "../../core/src/types.ts";
import { h, icon } from "./dom.ts";
import { copyable, popover } from "./ui.ts";

/** This server, as people reach it */
const here = () => location.origin;

/** What a person pastes to their agent, filled in for this workspace. The agent learns the rest from fontego itself. */
function agentPrompt(w: WorkspaceInfo): string {
  return [
    `Work with the Fontego workspace "${w.name}" (${w.slug}) at ${here()}.`,
    "If the fontego command is missing, install it: npm i -g fontego.",
    "Run fontego help --agent first and follow it.",
    `Sign in with fontego login ${here()}: I'll approve it in the browser.`,
    `Then make a synced copy with fontego clone ${w.slug}, and sync when you finish each piece of work.`,
    "If fontego setup has never run on this computer, run it, so my other agents know fontego too.",
  ].join("\n");
}

function copyForAgent(text: string): Node[] {
  const b = h("button", { class: "small-button primary-small pressable", type: "button" }, icon("agent"), "Copy for your agent");
  b.addEventListener("click", async () => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    b.replaceChildren(icon("agent"), "Copied: paste it to your agent");
  });
  return [h("pre", { class: "agent-prompt" }, text), h("div", { class: "copy-for-agent" }, b)];
}

/** Once per computer: the CLI, signing in, and teaching the agents there */
export const firstTimeSteps = () =>
  h(
    "div",
    { class: "connect-steps" },
    h("span", { class: "small" }, "1. Install the CLI"),
    copyable("npm i -g fontego"),
    h("span", { class: "small" }, "2. Sign in: it opens the browser to confirm it’s you"),
    copyable(`fontego login ${here()}`),
    h("span", { class: "small" }, "3. Teach the AI agents on this computer to use it"),
    copyable("fontego setup"),
    h(
      "p",
      { class: "muted small" },
      "Without npm, on macOS and Linux: ",
      h("code", {}, "brew install fontego-ai/tap/fontego"),
      " or ",
      h("code", {}, "curl -fsSL https://fontego.ai/install.sh | sh"),
      ". On Windows, with Scoop: ",
      h("code", {}, "scoop bucket add fontego https://github.com/fontego-ai/scoop-bucket"),
      " and ",
      h("code", {}, "scoop install fontego/fontego"),
      ".",
    ),
  );

export function connectPopover(w: WorkspaceInfo, anchor: HTMLElement) {
  popover(anchor, "Use it on your computer", [
    h(
      "section",
      {},
      h("h3", {}, "Work on it from your computer"),
      h("p", { class: "muted small" }, "You and your agent get a normal folder that stays in sync with everyone."),
      h(
        "div",
        { class: "connect-steps" },
        h("span", { class: "small" }, "1. Get the folder"),
        copyable(`fontego clone ${w.slug}`),
        h("span", { class: "small" }, "2. Keep it in sync while you work"),
        copyable(`fontego watch ${w.slug}`),
      ),
    ),
    h(
      "section",
      {},
      h("h3", {}, "Or ask your agent"),
      h("p", { class: "muted small" }, "Paste this to Claude Code, Codex, Copilot or any agent with a terminal. It sets everything up, and you only approve the sign-in in the browser."),
      ...copyForAgent(agentPrompt(w)),
    ),
    h("section", {}, h("h3", {}, "First time on this computer?"), firstTimeSteps()),
  ]);
}
