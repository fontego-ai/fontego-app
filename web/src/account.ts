// Your account, from the foot of the sidebar: who you are here, a link to set a new password, where you are signed in
// (server admins, for now: the API lists sessions only for them) and how to connect another computer.

import { sessionsTable } from "./admin.ts";
import { api } from "./api.ts";
import { append, clear, h } from "./dom.ts";
import { firstTimeSteps } from "./connect.ts";
import { act, button, cliLine, section, takeNotice, type Page } from "./ui.ts";

export async function renderAccount(page: Page) {
  const { main, me, signal } = page;
  const admin = me.user.isAdmin;
  const [sessions, mail] = admin
    ? await Promise.all([api.admin.sessions(signal).then((l) => l.filter((s) => s.user.email === me.user.email)), api.admin.mail(signal).catch(() => null)])
    : [null, null];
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
  const setting = (id: string, label: string, value: string, hint: string) =>
    h(
      "div",
      { class: "setting" },
      h("label", { for: id }, label),
      h("input", { id, value, disabled: true }),
      h("div", { class: "setting-actions" }),
      h("p", { class: "muted small setting-hint" }, hint),
    );
  clear(main);
  append(main, [
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Your account"), h("p", { class: "muted" }, `In ${page.appName}, ${location.host}`))),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      section(
        "Profile",
        h(
          "div",
          { class: "settings-form" },
          setting("acc-name", "Name", me.user.name, "The name you gave when you joined: others see it beside what you change."),
          setting("acc-email", "Email", email, "The address you sign in with."),
        ),
      ),
      section("Password", h("p", { class: "muted small" }, "We send you a link to set a new one."), h("div", { class: "actions" }, sendLink), cliLine(`fontego password-reset ${email}`)),
      sessions
        ? section(
            "Where you are signed in",
            h("p", { class: "muted small" }, "Signing one out closes it at once. Your agents work through the fontego on each computer."),
            sessionsTable(sessions, me, (action) => act(signal, page.redraw, action)),
          )
        : null,
      section(
        "Connect another computer",
        h("p", { class: "muted small" }, "On a machine without a browser, add ", h("code", {}, "--device"), " to the sign-in and type the code ", h("a", { href: "#/device" }, "here"), "."),
        firstTimeSteps(),
      ),
    ),
  ]);
}
