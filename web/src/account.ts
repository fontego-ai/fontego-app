// Your account, from the foot of the sidebar: your name (yours to change) and your email (a server admin changes it),
// a link to set a new password, where you are signed in, and how to connect another computer.

import { sessionsTable } from "./admin.ts";
import { api } from "./api.ts";
import { append, clear, h } from "./dom.ts";
import { firstTimeSteps } from "./connect.ts";
import { forgetPeople } from "./people.ts";
import { act, button, cliLine, section, takeNotice, type Page } from "./ui.ts";

function profile(page: Page): HTMLElement {
  const { me } = page;
  const name = h("input", { id: "acc-name", name: "name", value: me.user.name, autocomplete: "name", maxlength: 200, required: true });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const f = h(
    "form",
    { class: "settings-form" },
    h("div", { class: "setting" }, h("label", { for: "acc-name" }, "Name"), name, h("div", { class: "setting-actions" })),
    h(
      "div",
      { class: "setting" },
      h("label", { for: "acc-email" }, "Email"),
      h("input", { id: "acc-email", value: me.user.email, disabled: true }),
      h("div", { class: "setting-actions" }),
      h("p", { class: "muted small setting-hint" }, "A server admin can change it."),
    ),
    h("div", { class: "setting-save" }, submit),
  );
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const value = name.value.trim();
    if (!value) {
      name.setCustomValidity("Your name can’t be empty.");
      name.reportValidity();
      return;
    }
    submit.disabled = true;
    await act(page.signal, page.redraw, async () => {
      if (value === me.user.name) return "Nothing changed.";
      page.setMe(await api.updateMe({ name: value }));
      // Jump to lists people with their names: read them again
      forgetPeople();
      return "Saved.";
    });
  });
  name.addEventListener("input", () => name.setCustomValidity(""));
  return section("Profile", f, cliLine("fontego account set --name NAME"));
}

export async function renderAccount(page: Page) {
  const { main, me, signal } = page;
  const admin = me.user.isAdmin;
  const [sessions, mail] = await Promise.all([api.mySessions(signal), admin ? api.admin.mail(signal).catch(() => null) : Promise.resolve(null)]);
  if (signal.aborted) return;
  document.title = `Your account · ${page.appName}`;
  const email = me.user.email;
  const sendLink = button("Send me a link", async (b) => {
    b.disabled = true;
    await act(signal, page.redraw, async () => {
      await api.requestReset(email);
      if (admin && mail && mail.transport !== "smtp") return h("span", {}, "Not sent (no SMTP is configured). The link waits in ", h("a", { href: "#/admin/mail" }, "Admin › Mail"), ".");
      return `A link to set a new password is on its way to ${email}. It works once, for one hour.${admin ? "" : ` No mail? A server admin of ${page.appName} can pass it on to you.`}`;
    });
  });
  const mine = sessions.map((s) => ({ ...s, user: { email, name: me.user.name } }));
  clear(main);
  append(main, [
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Your account"), h("p", { class: "muted" }, `In ${page.appName}, ${location.host}`))),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      profile(page),
      section("Password", h("p", { class: "muted small" }, "We send you a link to set a new one."), h("div", { class: "actions" }, sendLink), cliLine(`fontego password-reset ${email}`)),
      section(
        "Where you are signed in",
        h("p", { class: "muted small" }, "Signing one out closes it at once. Your agents work through the fontego on each computer."),
        sessionsTable(mine, me, (action) => act(signal, page.redraw, action), (s) => api.closeMySession(s.id)),
        cliLine("fontego account sessions close ID"),
      ),
      section(
        "Connect another computer",
        h("p", { class: "muted small" }, "On a machine without a browser, add ", h("code", {}, "--device"), " to the sign-in and type the code ", h("a", { href: "#/device" }, "here"), "."),
        firstTimeSteps(),
      ),
    ),
  ]);
}
