import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  for (const slug of ["alpha", "beta"]) {
    const created = await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug.toUpperCase() });
    expect(created.status).toBe(201);
    const written = await server.call(server.adminToken, "POST", `/v1/workspaces/${slug}/changes`, {
      baseCommit: null,
      ops: [{ op: "put", path: `${slug}.md`, content: `# Inside ${slug}`, baseHash: null }],
    });
    expect(written.status).toBe(201);
  }
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

// Hold a fully buffered response. Cancelling its network request cannot stop this
// completion, so these tests also exercise the checks before updating the page.
function holdResponse(page: Page, pathname: string, fails: boolean) {
  return page.evaluateHandle(({ pathname, fails }) => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const network: { fetch(input: Request | URL | string, init?: RequestInit): Promise<Response> } = globalThis;
    const fetch = network.fetch.bind(network);
    network.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!new URL(response.url).pathname.endsWith(pathname)) return response;
      const buffered = new Response(await response.arrayBuffer(), response);
      started.resolve();
      await held.promise;
      if (fails) throw new Error("Delayed request failed");
      return buffered;
    };
    return {
      started: started.promise,
      release: async () => {
        held.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }, { pathname, fails });
}

async function signIn(page: Page) {
  page.setDefaultTimeout(3000);
  const code = await server.call(server.adminToken, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

for (const fails of [false, true]) {
  test(`the second workspace stays visible when the first tree ${fails ? "fails" : "finishes"} late`, async () => {
    const page = await browser.newPage();
    try {
      await signIn(page);
      const gate = await holdResponse(page, "/workspaces/alpha/tree", fails);

      await page.goto(server.url + "/#/w/alpha/f/alpha.md");
      await gate.evaluate((gate) => gate.started);
      await page.goto(server.url + "/#/w/beta/f/beta.md");
      await page.getByRole("heading", { name: "Inside beta" }).waitFor();
      await gate.evaluate((gate) => gate.release());

      expect(new URL(page.url()).hash).toBe("#/w/beta/f/beta.md");
      expect(await page.title()).toBe("beta.md · Fontego");
      expect(await page.locator(".ws-title h1").textContent()).toBe("BETA");
      expect(await page.locator(".explorer-path .crumbs").textContent()).toBe("beta/beta.md");
      expect(await page.locator(".ws-left .file-name").textContent()).toBe("beta.md");
      expect(await page.locator(".ws-left h1").textContent()).toBe("Inside beta");
      expect(await page.getByRole("alert").count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 15_000);
}

test("Back keeps the open file selected when a later history request returns", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(server.url + "/#/w/alpha/f/alpha.md");
    await page.getByRole("heading", { name: "Inside alpha" }).waitFor();
    const gate = await holdResponse(page, "/workspaces/alpha/history", false);
    await page.getByRole("link", { name: "History", exact: true }).click();
    await gate.evaluate((gate) => gate.started);
    await page.goBack();
    await page.locator('.ws-right .tabs a[aria-current="page"]', { hasText: "About" }).waitFor();
    await gate.evaluate((gate) => gate.release());
    await page.locator(".ws-panel.tab-about .blk-recent").waitFor();
    expect(await page.title()).toBe("alpha.md · Fontego");
    expect(await page.locator(".ws-left h1").textContent()).toBe("Inside alpha");
    expect(await page.locator(".ws-panel .history").count()).toBe(0);
  } finally {
    await page.close();
  }
});

test("a failed request for the current workspace displays its error", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    const gate = await holdResponse(page, "/workspaces/alpha/tree", true);
    await page.goto(server.url + "/#/w/alpha");
    await gate.evaluate((gate) => gate.started);
    await gate.evaluate((gate) => gate.release());
    expect(await page.getByRole("alert").textContent()).toContain("Delayed request failed");
  } finally {
    await page.close();
  }
});

for (const approve of [true, false]) {
  const choice = approve ? "Connect" : "Don't connect";
  test(`the CLI receives "${choice}" even after Back leaves the authorization page`, async () => {
    const page = await browser.newPage();
    const callbacks: string[] = [];
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== "/callback") return new Response(null, { status: 404 });
        callbacks.push(request.url);
        return new Response("The CLI received the browser's answer.");
      },
    });
    try {
      await signIn(page);
      const callback = new URL("/callback", listener.url);
      const state = crypto.randomUUID();
      const query = new URLSearchParams({
        client_id: "fontego-cli", redirect_uri: callback.href, state,
        code_challenge: "a".repeat(43), code_challenge_method: "S256",
      });

      const pending = Promise.withResolvers<Route>();
      await page.route("**/v1/oauth/authorize", (route) => pending.resolve(route));
      await page.goto(`${server.url}/#/authorize?${query}`);
      await page.getByRole("button", { name: choice, exact: true }).click();
      const request = await pending.promise;
      const decision = await request.fetch();
      expect(decision.ok()).toBe(true);
      const { redirect } = await decision.json();
      const result = new URL(redirect).searchParams;
      expect(result.getAll("state")).toEqual([state]);
      if (approve) {
        expect(result.get("code")).toBeTruthy();
        expect(result.has("error")).toBe(false);
      } else {
        expect(result.get("error")).toBe("access_denied");
        expect(result.has("code")).toBe(false);
      }

      await page.goBack();
      await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
      await request.fulfill({ response: decision });
      await page.waitForURL((url) => url.origin === callback.origin && url.pathname === "/callback");
      expect(callbacks).toEqual([redirect]);
    } finally {
      await page.close();
      listener.stop(true);
    }
  }, 15_000);
}
