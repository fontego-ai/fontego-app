// Your account, from the foot of the sidebar: your photo and your name (yours to change) and your email (a server admin
// changes it), a link to set a new password, where you are signed in, the apps you connected (claude.ai...), your
// tokens for CI and scripts, and how to connect another computer.

import { PHOTO_LIMITS } from "../../core/src/photo.ts";
import { sessionsTable } from "./admin.ts";
import { api } from "./api.ts";
import { appsSection } from "./apps.ts";
import { append, clear, h } from "./dom.ts";
import { firstTimeSteps } from "./connect.ts";
import { forgetPeople } from "./people.ts";
import { base64Of, cropEditor, drawSquare, mb, readPhoto, release, type PickedPhoto } from "./photo-crop.ts";
import { tokensSection } from "./tokens.ts";
import { act, avatar, button, cliLine, section, setNotice, takeNotice, type Page } from "./ui.ts";

/**
 * Your photo, beside your name. Choosing one shows in its place the square that will be kept, starting with the one in
 * the middle, for you to move and zoom (photo-crop.ts); only Save photo, or the form's Save with the name, sends it, and
 * Remove takes yours away. What is sent is that square, drawn here as a PNG: where the photo was taken and the rest of
 * what the file carries never leave the browser, and any picture the browser reads will do. The server checks it and
 * keeps it whole, since it is square, as it keeps the square in the middle of a file the CLI sends. `picked` is the
 * square chosen and not saved yet, drawn for the form.
 */
function photoRow(page: Page): { row: HTMLElement; picked: () => HTMLCanvasElement | null } {
  const row = h("div", { class: "setting" });
  let picked: PickedPhoto | null = null;
  const drop = () => {
    if (picked) release(picked);
    picked = null;
  };
  // The page drawn again (after saving, or any action) or left lets go of a photo chosen here
  page.signal.addEventListener("abort", drop, { once: true });
  const draw = () => {
    const input = h("input", { id: "acc-photo", type: "file", accept: "image/png,image/jpeg,image/webp" });
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return;
      const photo = await readPhoto(file);
      if (typeof photo === "string") {
        setNotice({ ok: false, content: photo });
        await page.redraw();
        return;
      }
      drop();
      picked = photo;
      draw();
      document.getElementById("acc-photo-frame")?.focus();
    });
    const has = !!page.me.user.photoUrl;
    const choose = h("label", { class: "small-button pressable file-button" }, picked || has ? "Choose another" : "Choose a photo", input);
    const save = (photo: () => Promise<string | null>, done: string) => (b: HTMLButtonElement) => {
      b.disabled = true;
      void act(page.signal, page.redraw, async () => {
        page.setMe(await api.updateMe({ photo: await photo() }));
        // People and Jump to show it: read them again
        forgetPeople();
        return done;
      });
    };
    const buttons = picked
      ? [
          button("Save photo", save(() => base64Of(drawSquare(picked!)), "Your photo is saved. People see it beside your name."), "primary-small"),
          button("Cancel", () => {
            drop();
            draw();
          }),
          choose,
        ]
      : [choose, has ? button("Remove", save(async () => null, "Your photo is removed: the empty silhouette shows in its place."), "danger") : null];
    clear(row);
    append(row, [
      h("label", { for: "acc-photo" }, "Photo"),
      h(
        "div",
        { class: "photo-pick" },
        picked ? cropEditor(picked, { frame: "acc-photo-frame", help: "acc-photo-help" }) : avatar(page.me.user, "lg"),
        h("div", { class: "photo-buttons" }, buttons),
      ),
      h("div", { class: "setting-actions" }),
      h(
        "p",
        { id: "acc-photo-help", class: "muted small setting-hint" },
        picked
          ? "Drag the photo to choose what is kept, and zoom with the slider, the wheel or two fingers; or use the arrow keys, + and −. The circle is how it shows. Nothing is saved until you save it."
          : `PNG, JPEG or WebP, up to ${mb(PHOTO_LIMITS.maxBytes)}. You choose the square that is kept; where it was taken, the camera and the rest of what the file carries inside are removed.`,
      ),
    ]);
  };
  draw();
  return { row, picked: () => (picked ? drawSquare(picked) : null) };
}

function profile(page: Page): HTMLElement {
  const { me } = page;
  const name = h("input", { id: "acc-name", name: "name", value: me.user.name, autocomplete: "name", maxlength: 200, required: true });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const photo = photoRow(page);
  const f = h(
    "form",
    { class: "settings-form" },
    photo.row,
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
    // A photo chosen and not saved yet goes with the name: Save keeps what the form shows
    const square = photo.picked();
    await act(page.signal, page.redraw, async () => {
      if (value === me.user.name && !square) return "Nothing changed.";
      page.setMe(await api.updateMe({ ...(value !== me.user.name ? { name: value } : {}), ...(square ? { photo: await base64Of(square) } : {}) }));
      // Jump and People list people with their names and photos: read them again
      forgetPeople();
      return "Saved.";
    });
  });
  name.addEventListener("input", () => name.setCustomValidity(""));
  return section("Profile", f, cliLine("fontego account set --name NAME --photo FILE"));
}

export async function renderAccount(page: Page) {
  const { main, me, signal } = page;
  const admin = me.user.isAdmin;
  // The workspaces a token of yours can reach: the ones you are a member of (your own row in People), not archived
  const [sessions, mail, tokens, apps, self] = await Promise.all([
    api.mySessions(signal),
    admin ? api.admin.mail(signal).catch(() => null) : Promise.resolve(null),
    api.myTokens(signal),
    api.myApps(signal),
    api.person(me.user.id, signal),
  ]);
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
        h(
          "p",
          { class: "muted small" },
          "Signing one out closes it at once. Each computer, server or container signs in as you with ",
          h("code", {}, "fontego login"),
          ", and its agents work through it. Name each one so you can tell them apart.",
        ),
        sessionsTable(
          mine,
          me,
          (action) => act(signal, page.redraw, action),
          (s) => api.closeMySession(s.id),
          (s, label) => api.renameMySession(s.id, label),
        ),
        cliLine("fontego account sessions rename ID NAME"),
        cliLine("fontego account sessions close ID"),
      ),
      appsSection(apps, (action) => act(signal, page.redraw, action)),
      tokensSection({
        tokens,
        mine: self.workspaces.filter((w) => !w.archivedAt).map((w) => ({ slug: w.slug, name: w.name })),
        run: (action) => act(signal, page.redraw, action),
      }),
      section(
        "Connect another computer",
        h(
          "p",
          { class: "muted small" },
          "Run ",
          h("code", {}, "fontego login"),
          " there. Where there is no browser (a server, a container, over SSH) it shows a code: type it ",
          h("a", { href: "#/device" }, "here"),
          ".",
        ),
        firstTimeSteps(),
      ),
    ),
  ]);
}
