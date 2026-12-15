---
title: One-click installs
description: Fontego from the app stores of self-hosting platforms (Unraid, Umbrel, Runtipi, Portainer, TrueNAS, CasaOS, Cosmos, Dokploy, Easypanel) and Render's Deploy button.
---

Several self-hosting platforms install Fontego from their app store or from a template, without a terminal. Each one
runs the server's image, pinned to a release, keeps `/data` on the platform's storage, and asks for the admin's email.
The templates live in [fontego-ai/app-stores](https://github.com/fontego-ai/app-stores), which moves them to each new
release.

| Platform | Where Fontego is | Tested on |
|---|---|---|
| [Render](#render) | the Deploy button | not yet on a paid instance |
| [Umbrel](#umbrel) | a community app store | umbrelOS 2.0.2 |
| [Runtipi](#runtipi) | an app store | Runtipi 4.12.0 |
| [Portainer](#portainer) | App Templates | Portainer CE 2.45.3 |
| [TrueNAS](#truenas) | the community train | TrueNAS's app tests |
| [Unraid](#unraid) | Community Applications | Unraid's own template code |
| [CasaOS and ZimaOS](#casaos-and-zimaos) | the official app store, in review | CasaOS 0.4.15, ZimaOS 1.8.1 |
| [Cosmos](#cosmos) | the official market, in review | Cosmos 0.24.1 |
| [Dokploy](#dokploy) | its templates, from their next release | Dokploy, December 2026 |
| [Easypanel](#easypanel) | its templates, in review | Easypanel 2.41.2 |

"Tested" means from an empty install to a workspace cloned and synced with the CLI.

## What they all have in common

- **The public URL** (`FONTEGO_PUBLIC_URL`): the address people's browsers and CLIs use, which goes in every link. Some
  platforms fill it in from the address they give the app; the others ask for it. Only the scheme, the host and the
  port: `http://192.168.1.20:8740`, or `https://fontego.example.org` behind a reverse proxy.
- **The admin's email** (`FONTEGO_INIT_ADMIN`). As it starts, the server makes that person its admin and prints a link
  to choose the password in its log: **open the link in the container's log.** It works once, for an hour; restart the
  app for a new one, and open the last link. With mail set up, it goes to the admin's address too. The details are in
  [Install](/self-hosting/install/#as-it-starts-without-a-terminal).
- **Optionally, a first workspace** (`FONTEGO_INIT_WORKSPACE`), empty or with the sample one
  (`FONTEGO_INIT_WORKSPACE_TEMPLATE=demo`), and **mail** (`FONTEGO_SMTP_HOST` and the rest, or later in the web app:
  Admin › Settings › Mail).
- **Then, on each computer:** install the CLI (`npm i -g fontego`, or
  `curl -fsSL https://fontego.ai/install.sh | sh`), sign in and clone:

  ```sh
  fontego login https://fontego.example.org
  fontego clone notes
  ```

  On a plain `http://` address to another machine, such as a NAS on your network, sign in with
  `fontego login http://192.168.1.20:8740 --allow-http`: over plain http every password and token crosses the network
  as it is, so the CLI asks you to say so.
- **Updates:** each template names one release. When a new one comes out, the platform offers the update (Umbrel,
  Runtipi, TrueNAS), or you change the image's tag in the app's settings (the others).

Before others use it, see [Production](/self-hosting/production/): HTTPS, mail and backups.

## Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/fontego-ai/fontego-app)

The button creates a Blueprint from `render.yaml`: one web service from the published image, with its data on a 1 GB
disk at `/data`. **A disk needs a paid instance type** (Starter or above, and the disk is billed apart): Render's free
instances have none, and without one every workspace and account would be lost at each deploy.

1. Click the button, sign in to Render, and give the admin's email (`FONTEGO_INIT_ADMIN`) when it asks.
2. When the service is live, open its **Logs** and the link there to choose the password.
3. On each computer: `fontego login https://YOUR-SERVICE.onrender.com`, then `fontego clone`.

The public URL is the service's `onrender.com` address, which Render gives the server (`RENDER_EXTERNAL_URL`). With a
domain of your own, add it in Render and set `FONTEGO_PUBLIC_URL` to it in the service's Environment. To update, change
the image's tag in the service's Settings and deploy: Render doesn't pull a new image by itself.

This template hasn't been tried on a paid Render instance yet; if something fails there, please
[open an issue](https://github.com/fontego-ai/fontego-app/issues).

## Umbrel

1. In umbrelOS, open the App Store, then the ⋯ menu › **Community App Stores**.
2. Add `https://github.com/fontego-ai/app-stores`, open the Fontego store and install Fontego.
3. Umbrel has no install form, so the admin is `admin@umbrel.local`. Right-click Fontego on the home screen ›
   **Troubleshoot**: the link to choose that admin's password is in the log.
4. Sign in at `http://umbrel.local:8740`, and change that address to yours in Admin › Users.
5. On each computer: `fontego login http://umbrel.local:8740 --allow-http`.

If people reach your Umbrel at another address (another name, Tailscale, a domain), set `FONTEGO_PUBLIC_URL` in the
app's settings (umbrelOS 2.0). Umbrel's own login doesn't sit in front of Fontego: the people you invite, their CLIs
and their agents sign in to Fontego itself.

## Runtipi

1. In Runtipi (4.7.0 or newer), **Settings › App Stores › Add App Store**, and paste
   `https://github.com/fontego-ai/app-stores`.
2. Open Fontego in the App Store and **Install**: give the admin's email and, optionally, a first workspace.
3. In the app's **Logs** tab, open the link to choose the password.
4. On each computer: `fontego login http://RUNTIPI-IP:8740 --allow-http` (without `--allow-http` on an exposed
   `https://` domain).

Runtipi opens every app's data folder to all users of the host at each start, so `fontego-server doctor` reports the
data folder there: keep the host's logins for yourself.

## Portainer

1. In Portainer, **Settings › App Templates**, set the URL to
   `https://raw.githubusercontent.com/fontego-ai/app-stores/main/portainer/portainer-template.json`, and save.
2. **Templates › Application › Fontego**: fill in the public URL and the admin's email (and, if you like, the host's
   port and a first workspace), and **Deploy the stack**.
3. **Containers › fontego-server-1 › Logs**: open the link to choose the password.

The stack is Fontego's `compose.yaml` with one version of the image. Mail settings go in the stack's environment
variables (`FONTEGO_SMTP_HOST` and the rest), or later in the web app.

## TrueNAS

1. **Apps › Discover Apps**, search for Fontego (community train), **Install**.
2. Set the public URL (such as `http://truenas.local:30656`, or your `https://` address) and the admin's email. A first
   workspace and mail go in **Additional Environment Variables** (`FONTEGO_INIT_WORKSPACE`, `FONTEGO_SMTP_HOST` and the
   rest); mail can also be set later in the web app.
3. Keep the port (30656) and the storage (an ixVolume, or a host path with Automatic Permissions), and **Install**.
4. When it's running, the app's **Workloads › View Logs**: open the link to choose the password.

The server runs as TrueNAS's apps user (568), with its data folder closed to it (0700), a read-only root filesystem
and no Linux capabilities. TrueNAS offers each new release as an update of the app.

## Unraid

Fontego is in [Community Applications](https://ca.unraid.net/apps/fontego-1yd2ne70qzpohv).

1. **Apps**, search for Fontego, **Install**.
2. Set **Public URL** (`http://YOUR-UNRAID-IP:8740`, or your `https://` domain) and **Admin email**, and apply.
3. Docker tab, Fontego's icon › **Logs**: open the link to choose the password.

Unraid keeps the data in `/mnt/user/appdata/fontego`, owned by `nobody:users`, the user the container runs as, with a
read-only root filesystem, no Linux capabilities, and at most 1 GB of memory and one CPU (raise `--memory`,
`--memory-swap` and `--cpus` in Extra Parameters for big workspaces).

## CasaOS and ZimaOS

Fontego is in review for the CasaOS app store, which ZimaOS uses too. Once it's there:

1. Open the App Store and find Fontego (category AI).
2. Install it with your own settings (ZimaOS: **Custom Installation**; CasaOS: the arrow next to Install, **Custom
   Install**), and set `FONTEGO_PUBLIC_URL` to the address you'll open it at, such as `http://192.168.1.10:8740`, and
   `FONTEGO_INIT_ADMIN` to the admin's email. With a plain Install, set them afterwards in the app's settings (ZimaOS:
   ⋯ › **Manage**; CasaOS: **Settings**) and save: the app restarts.
3. The app's log (ZimaOS: ⋯ › **Logs**; CasaOS: **Settings**, the terminal icon, **Logs**): open the link to choose the
   password.
4. On each computer: `fontego login http://192.168.1.10:8740 --allow-http`.

The data is in `/DATA/AppData/fontego/data`. The container starts as root only to give that folder to the server's
user and close it (0700), then runs the server as that user, with no capabilities.

## Cosmos

Fontego is in review for Cosmos's market. Once it's there:

1. **Market**, search for Fontego, **Install**.
2. Give the admin's email and, optionally, a first workspace and mail. Keep or change the hostname Cosmos suggests:
   the public URL is made from it.
3. **ServApps › Fontego › Logs**: open the last link to choose the password.

Cosmos's own login doesn't sit in front of Fontego, which has its own accounts for people, CLIs and agents.

## Dokploy

Dokploy has accepted Fontego's template, which comes with the next release of its templates. Once it's there:

1. In a project, **Create Service › Template**, search for Fontego, **Create**.
2. In the service's **Environment**, write the admin's email in `FONTEGO_INIT_ADMIN` and, optionally, a first
   workspace and mail. **Deploy**.
3. **Logs**: open the link to choose the password. For a new one, **Stop** and **Start** the service (a deploy with
   nothing changed keeps the container).
4. When you turn on HTTPS for the domain, or move it to your own, change `FONTEGO_PUBLIC_URL` to match and deploy
   again.

## Easypanel

Fontego is in review for Easypanel's templates. Once it's there:

1. In a project, **Templates › Fontego**: give the admin's email and, optionally, a first workspace and mail.
   **Create**.
2. The service's **Overview › Logs**: open the link to choose the password.
3. For your own domain, add it in **Domains**, make it the primary one, and **Deploy** again: the public URL follows.
