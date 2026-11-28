// The README's screenshots, taken again from the code as it is: a throwaway server in a temporary folder with the demo
// workspace (made-up data), a second person whose agent changes a price, and the web app in a headless Chromium,
// never a window on screen. Writes .github/readme/{workspace,file}-{light,dark}.webp, lossless.
//
//   bun scripts/screenshots.ts            (needs: bunx playwright install chromium, once)

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";

const APP = join(import.meta.dir, "..");
const OUT = join(APP, ".github/readme");
const MAIN = join(APP, "server/src/main.ts");
const DATA = mkdtempSync(join(tmpdir(), "fontego-screenshots-"));
const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const PORT = free.port;
free.stop(true);
const URL = `http://127.0.0.1:${PORT}`;
// Nothing of this machine's own Fontego settings comes in.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("FONTEGO_"))),
  FONTEGO_DATA_DIR: DATA,
  FONTEGO_HOST: "127.0.0.1",
  FONTEGO_PORT: String(PORT),
  FONTEGO_PUBLIC_URL: URL,
};

function fontegoServer(...args: string[]) {
  const run = Bun.spawnSync([process.execPath, MAIN, ...args, "--json"], { env, stderr: "inherit" });
  if (run.exitCode !== 0) throw new Error(`fontego-server ${args[0]} failed: ${run.stdout}`);
  return JSON.parse(run.stdout.toString());
}

let server: Bun.Subprocess | undefined;
let browser: Browser | undefined;
try {
  const init = fontegoServer("init", "marta@example.org", "--admin-name", "Marta Vidal", "--workspace", "demo",
    "--template", "demo", "--workspace-name", "Crumb & Co.",
    "--workspace-description", "Our bakery: what we sell, our clients and how we work with them.");
  fontegoServer("user", "add", "leo@example.org", "--name", "Leo Park");
  fontegoServer("member", "set", "demo", "leo@example.org", "editor");
  const { token } = fontegoServer("token", "create", "leo@example.org", "--workspaces", "demo", "--write", "--name", "laptop");

  server = Bun.spawn([process.execPath, MAIN, "serve"], { env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; ; i++) {
    if (await fetch(`${URL}/v1/health`).then((r) => r.ok, () => false)) break;
    if (i === 100) throw new Error("the server didn't start");
    await Bun.sleep(100);
  }

  // Leo's agent adds a loaf to the prices, as an agent working for him would.
  const edit = await fetch(`${URL}/v1/workspaces/demo/files/knowledge/pricing.md`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "fontego-agent": "claude-code" },
    body: JSON.stringify({
      old: "| Rye bread | 2.80 | 2026-10-01 |",
      new: "| Rye bread | 2.80 | 2026-10-01 |\n| Seeded spelt loaf | 3.60 | 2026-12-01 |",
    }),
  });
  if (!edit.ok) throw new Error(`the edit failed: ${edit.status} ${await edit.text()}`);

  // Marta chooses her password at the link init printed, and is signed in.
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(init.setupLink);
  const passwords = page.locator('input[type="password"]');
  await passwords.first().waitFor();
  for (let i = 0; i < (await passwords.count()); i++) await passwords.nth(i).fill("a-long-demo-password");
  await page.locator('form button[type="submit"]').first().click();
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();

  mkdirSync(OUT, { recursive: true });
  const shoot = async (name: string) => {
    await Bun.sleep(1000); // presence and the last changes come in after the page
    const png = await page.screenshot();
    await Bun.write(join(OUT, `${name}.webp`), await new Bun.Image(png).webp({ lossless: true }).bytes());
    console.log(join(".github/readme", `${name}.webp`));
  };
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${URL}/#/w/demo`);
    await page.locator(".ws-left").waitFor();
    await shoot(`workspace-${scheme}`);
    await page.goto(`${URL}/#/w/demo/f/knowledge/pricing.md`);
    await page.getByText("Seeded spelt loaf").first().waitFor();
    await shoot(`file-${scheme}`);
  }
} finally {
  await browser?.close();
  server?.kill();
  await server?.exited;
  rmSync(DATA, { recursive: true, force: true });
}
