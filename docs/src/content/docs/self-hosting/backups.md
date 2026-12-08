---
title: Backups
description: Back up Fontego while it runs, schedule it, take the backups off the machine, and restore one, also on another machine.
---

Fontego doesn't back itself up: you schedule it, with one command that runs while the server does.

```sh
docker compose exec -T server fontego-server backup /backups/$(date +%Y%m%d-%H%M%S)
```

A backup is one folder with everything the server knows:

- `gate.db`, the database: people and their photos, sessions and tokens (only their hashes), connected apps, workspaces
  and their members, settings, conversations, the logs;
- `workspaces/<id>.bundle`, each workspace's files and whole history, as a [Git bundle](https://git-scm.com/docs/git-bundle);
- `manifest.json`, written last: the version and schema that made it, and each file's size and SHA-256, so a restore
  can tell a whole backup from one cut short or changed on the way.

What isn't in it is your deployment's, so keep it with your deployment: the config file, the `FONTEGO_*` variables,
the SMTP password file, your templates (`templatesDir`) and extensions (`extensionsDir`), and the `compose.yaml` and
`.env` of a Docker install.

A backup holds every account and the hashes of their secrets: keep it as safe as the server itself.

## Making one

In Docker, `compose.yaml` mounts a volume at `/backups`, apart from the data:

```sh
docker compose exec -T server fontego-server backup /backups/$(date +%Y%m%d-%H%M%S)
```

Without Docker, give any folder outside the data folder, best on another disk:

```sh
fontego-server backup /var/backups/fontego/$(date +%Y%m%d-%H%M%S)
```

The folder must be new or empty. The backup is written next to it as `NAME.partial` and renamed when it is whole, so
a backup that stopped half-way never looks like one. It copies the database first and every repository after it, so the
database never names a commit the backup doesn't have; what is written while it runs is in the repositories, and a
restored server takes it in.

It runs beside the server without stopping it: the database is read in one transaction (writes go on), and each
repository is streamed to its file by Git, one at a time, without searching for deltas. A backup takes about as much
room as the data folder; before writing anything, it checks there is room for it (and, on the data folder's own disk,
1 GiB more for the server). `--json` prints its manifest.

## Scheduling it

Two options make it a job:

- `--stamp` touches a file when the backup is whole. Declare it in the server's config, `FONTEGO_BACKUP_STAMP`
  (or `stamp` in `[backups]`), and `fontego-server doctor` checks how old it is: it fails past `maxAgeHours` (36 by
  default), so a job that stopped doesn't go unseen.
- `--keep N` keeps the `N` newest backups in that folder, this one included, and removes the older ones (and any a
  stopped backup left half-written). It only ever removes folders with a backup's manifest. Give each server its own
  folder.

With Docker, add the stamp to the `environment` of `compose.yaml` (`FONTEGO_BACKUP_STAMP: /backups/last-ok`), then
a systemd timer on the machine:

```ini
# /etc/systemd/system/fontego-backup.service
[Unit]
Description=Fontego backup

[Service]
Type=oneshot
WorkingDirectory=/srv/fontego
ExecStart=/bin/sh -c 'docker compose exec -T server fontego-server backup /backups/$(date +%%Y%%m%%d-%%H%%M%%S) --stamp --keep 7'
```

```ini
# /etc/systemd/system/fontego-backup.timer
[Unit]
Description=Fontego backup, every night

[Timer]
OnCalendar=*-*-* 03:15
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
systemctl enable --now fontego-backup.timer
```

Or a line in cron, where `%` has to be written `\%`:

```sh
15 3 * * * cd /srv/fontego && docker compose exec -T server fontego-server backup /backups/$(date +\%Y\%m\%d-\%H\%M\%S) --stamp --keep 7
```

## Taking them off the machine

A backup on the same machine doesn't survive the machine. Copy each one somewhere else, with the tool you already use.

The folder of backups is on the machine: the `backups` volume, at
`docker volume inspect -f '{{ .Mountpoint }}' fontego-server_backups` (readable by root; the volume's name starts with
your install's project name), or a folder of yours: set `FONTEGO_BACKUPS=/srv/fontego-backups` in the `.env` next to
`compose.yaml`, with the folder owned by `1000:1000`, the server's user in the container.

For example with [restic](https://restic.net), which encrypts and keeps its own history, run after the backup in the
same job:

```sh
restic -r sftp:backup@elsewhere:/srv/restic/fontego backup /srv/fontego-backups --exclude '*.partial'
restic -r sftp:backup@elsewhere:/srv/restic/fontego forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune
```

Or with [rclone](https://rclone.org), to any storage it knows, encrypted with its `crypt` remote:

```sh
rclone copy /srv/fontego-backups/20261208-031500 offsite-crypt:fontego/20261208-031500
```

Copy only folders with a `manifest.json`, the whole ones. Now and then, restore one somewhere else to know they work:
it is the only real test of a backup.

## Restoring

`fontego-server restore` checks the whole backup first: that it is whole, of a format and a schema this version
knows (if not, it says which version does), and that every file has its size and SHA-256. Nothing is written until
all of that holds.

### Everything, into an empty data folder

On a new machine, or when the data is lost: with the server stopped, into an empty data folder (an empty volume in
Docker). Put the backup in the backups volume or folder, then:

```sh
docker compose run --rm server restore /backups/20261208-031500
docker compose up -d --wait
docker compose exec server fontego-server doctor
```

Without Docker, with the data folder the server's config names:

```sh
FONTEGO_DATA_DIR=/var/lib/fontego fontego-server restore /var/backups/fontego/20261208-031500
```

People, their roles, sessions and tokens, settings and every workspace's history come back as they were. The changes
written while the backup ran come back too, with who wrote them: the server logs them when it starts. A data folder
with anything in it is refused; to restore over a broken install, stop it and move its data folder aside first (in
Docker, `docker compose down` and remove its data volume, `docker volume rm fontego-server_data`, once you are sure).

### Only the database

`--database` puts back only `gate.db`, next to the repositories that are there. It is for going back after an upgrade
that went wrong, when the newer version moved the database forward and the older one won't open it: with the server
stopped, and the older version's `fontego-server` (0.4.0 or later: `restore` came in 0.4.0),

```sh
docker compose stop server
FONTEGO_VERSION=0.4.0 docker compose run --rm server restore /backups/20261208-031500 --database
FONTEGO_VERSION=0.4.0 docker compose up -d --wait
```

The database that was there is set aside as `gate.db.before-restore-DATE`, never deleted. It is refused while a
server has the database open, and when any repository changed since the backup (a new commit, a new workspace): the
database and the repositories wouldn't match. Then restore the whole backup into an empty data folder instead.

## Moving to another machine

1. Set up the new machine as an [install](/self-hosting/install/), with your `compose.yaml`, `.env`, config and secrets,
   but don't start it.
2. On the old one, stop the server and take a last backup, so nothing is written after it:

   ```sh
   docker compose stop server
   docker compose run --rm server backup /backups/move
   ```

3. Copy that folder to the new machine's backups folder (`rsync -a`, or through your off-site copy), restore it there
   and start it, as in [Everything, into an empty data folder](#everything-into-an-empty-data-folder).
4. Point your proxy or DNS at the new machine.

With the same public URL, everyone's sessions, tokens and connected apps keep working. With a new one, people sign the
CLI in again (`fontego login` with the new address) and reconnect their apps, since a connected app belongs to the
address it was given.
