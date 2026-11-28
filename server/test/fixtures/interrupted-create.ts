// Starts creating a workspace from the demo template and dies at one step, as a crash would: SIGKILL, so nothing
// after it runs, not even the clean-up of a failed creation. For creation.test.ts.
//
//   bun interrupted-create.ts DATA_DIR SLUG STEP
//
// STEP: reserved (the id is reserved, no repository yet), initialized (an empty repository, no files) or filled
// (the files are in and logged, not published yet).

import { loadConfig } from "../../src/config.ts";
import { buildContext } from "../../src/server.ts";
import { createWorkspace, sourceFrom } from "../../src/workspaces/import.ts";

const [dir, slug, step] = process.argv.slice(2) as [string, string, string];
const ctx = buildContext(loadConfig({ FONTEGO_DATA_DIR: dir }));
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("still alive");
};
if (step === "reserved") ctx.repos.create = async () => die();
else if (step === "initialized") ctx.repos.commit = async () => die();
else if (step === "filled") ctx.workspaces.publish = () => die();
else throw new Error(`unknown step ${step}`);

const admin = ctx.users.list().find((u) => u.is_admin)!;
await createWorkspace(ctx, slug, {}, sourceFrom({ template: "demo" }), {
  user: { id: admin.id, name: admin.name, email: admin.email },
  by: null,
  client: "fontego-server",
  agent: null,
});
console.log("the creation wasn't interrupted");
