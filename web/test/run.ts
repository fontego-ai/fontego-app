// Runs the web's tests in a real browser: every web/test/*.browser.ts, each in its own `bun test` process, one after
// another (each starts its own server and Chromium, and one process would make them share both). A new file here
// runs without touching package.json. Words after the command keep only the files whose name has one of them:
// `bun run test:browser people flows`.

import { Glob } from "bun";

const dir = import.meta.dir;
const only = process.argv.slice(2);
const files = [...new Glob("*.browser.ts").scanSync(dir)]
  .filter((f) => only.length === 0 || only.some((w) => f.includes(w)))
  .sort();

if (files.length === 0) {
  console.error(only.length ? `No browser test matches ${only.join(", ")}.` : `No browser tests in ${dir}.`);
  process.exit(1);
}

for (const f of files) {
  const run = Bun.spawnSync([process.execPath, "test", `${dir}/${f}`], { stdout: "inherit", stderr: "inherit" });
  if (run.exitCode !== 0) {
    console.error(`\n${f} failed.`);
    process.exit(run.exitCode || 1);
  }
}
