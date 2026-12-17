# Security Policy

## Supported Versions

This project releases continuously via git tags. Only the latest release is officially supported for security updates and bug fixes.

## Reporting a Vulnerability

To report a security vulnerability privately, please use GitHub's private vulnerability reporting feature:

1. Navigate to the [Security tab](https://github.com/NaturalDevCR/Snapcast-Manager/security) of the repository
2. Click "Report a vulnerability"
3. Provide details of the vulnerability through the GitHub Security Advisory

This ensures your report reaches the maintainers confidentially and allows time for a fix before public disclosure.

## Threat Model

Snapcast Manager is designed for **trusted local/LAN environments only**. It runs as the unprivileged `snapmanager` account, but that account's `sudo` grants make it **equivalent to root**, as described under "Privilege model". Anyone who controls the app, including any web admin, should be treated as having root on the host.

**Important security considerations:**

- This application should **not** be exposed directly to the public internet without a reverse proxy and TLS encryption
- It is intended for use on trusted networks where all users are authorized to manage system services
- In multi-tenant or untrusted network scenarios, place the application behind a reverse proxy with strong authentication and TLS

A broader security-hardening effort is tracked in [`docs/superpowers/plans/2026-08-18-professional-hardening.md`](docs/superpowers/plans/2026-08-18-professional-hardening.md) (Stage 1), which includes additional security improvements planned for future releases.

## Privilege model (Task 16)

As of the version that ships `scripts/install.sh`'s Task-16 changes, Snapcast
Manager no longer runs its own service as root (or as whatever user happened
to run the installer). It runs as a dedicated, unprivileged system account,
`snapmanager`, created by the installer as:

```
useradd --system --no-create-home --shell /usr/sbin/nologin --groups audio snapmanager
```

`--system` places it in the system UID range (not a regular login account).
`--no-create-home`/`--shell /usr/sbin/nologin` mean it cannot be logged into
interactively. It is a member of the `audio` group only because the ALSA/FIFO
paths this app manages (`/run/snapcast-manager`'s FIFOs, `alsactl store`)
already expect group-`audio` access.

### What `snapmanager` can do

**Directly (no elevation, plain filesystem access), because the installer
`chown`s these paths to `snapmanager:snapmanager`:**
- The entire `/opt/snapcast-manager` install tree, including `server/data/`
  (the SQLite database) and `server/snapshots/` (config snapshots).
- `/etc/snapserver.conf.d/` -- written directly via `writeFileAtomic()`
  (`platform/files.ts`) in `server/src/services/config.ts`, never through
  `sudo`. The installer `chown -R`s this DIRECTORY (not just files in it)
  to `snapmanager`, and `writeFileAtomic()` needs write access to the
  containing directory (it creates its temp file there before renaming it
  into place), which this directory genuinely has.
- `/etc/snapcast-manager/` (watchdog config) -- same pattern (directory
  `chown -R`'d, `writeFileAtomic()`), in `server/src/services/watchdog.ts`.
- `/etc/default/snapclient` -- writes directly via `fs.writeFile` in
  `server/src/routes/config.ts`; this one file's containing directory
  (`/etc`) is not `snapmanager`-writable, but `fs.writeFile` truncates the
  already-`chown`'d file in place rather than creating a new inode next to
  it, so it needs no directory permission.

**Via the scoped `sudo` grants in `/etc/sudoers.d/snapcast-manager`
(installed with `visudo -c` validation, mode `0440`, owned `root:root`):**
- `/etc/snapserver.conf`, `/etc/snapserver.conf.base`, and
  `/etc/snapserver.conf.bak` -- written via `installPrivilegedFile()`
  (`platform/files.ts`, sudo-elevated `cp`/`chmod`) in
  `server/src/services/config.ts`. **This changed from the row above** in a
  post-Task-24 review fix: the installer `chown`s these three paths
  INDIVIDUALLY, not their containing directory (`/etc` itself stays
  root-owned by design -- see `scripts/install.sh`'s comment above its
  `chown` loop for these three paths), so the plain-`fs.writeFile`-derived
  `writeFileAtomic()` (which needs to create a temp file IN THAT DIRECTORY
  before renaming it into place) fails with `EACCES` on a real install even
  though `snapmanager` owns the files themselves. `installPrivilegedFile()`
  stages the new content in a private, process-owned scratch directory and
  installs it via `sudo cp`/`sudo chmod`, which -- being root -- can write
  into `/etc` regardless of the directory's own permissions. `cp` onto an
  EXISTING destination file opens and overwrites that file's existing
  inode rather than unlinking/recreating it, so these three files remain
  `snapmanager`-owned after every write (verified empirically: `cp`'s
  destination inode number is unchanged before/after copying onto an
  existing file) -- this fix does not require broadening the installer's
  directory-ownership grants.
- Start/stop/restart/enable/disable exactly the systemd units this app
  manages: `snapserver.service`, `snapclient.service`, `shairport-sync.service`,
  `nqptp.service`, `mpd.service`, `mpd.socket`, `mympd.service`,
  `librespot.service`, plus the per-instance units it generates itself
  (`snapclient-manager-*.service`, `snapcast-radio-*.service`).
- `systemctl daemon-reload`, `systemctl unmask mpd.service`,
  `journalctl -u * -n * --no-pager` (read-only logs, sudo-gated because
  reading a privileged unit's journal typically requires it).
- Installing/removing Debian packages (`apt-get`, `dpkg`) and the general
  filesystem/user-management tools the installer and in-app package flows
  use (`mkdir`, `chmod`, `chown`, `rm`, `cp`, `mv`, `gpg`,
  `wget`, `useradd`, `groupadd`, `usermod`, `make`, `tar`, `ss -K *`,
  `alsactl store`, `systemd-analyze verify *`), and exactly one specific,
  versioned script: `bash /opt/snapcast-manager/server/scripts/install-shairport-sync.sh`.
  (`find` and `tee` were removed from this grant in a post-Task-16 fix pass
  -- see "Package-management is intentionally NOT narrowly restricted"
  below. `tar` was ADDED in a post-Task-65 fix pass -- see "`tar` is a
  separate, disclosed GTFOBins-class risk" below.)

**Root equivalence:** `snapmanager` must be treated as root. The `sudo` grants
are a record of what the app uses, not a containment boundary. No shell is
granted by name, but root code execution is still reachable in several ways:

- `sudo cp` and `sudo chmod` have no argument limits, and `/etc` is in
  `ReadWritePaths=`, so a file can be placed in `/etc/sudoers.d/`.
- `sudo apt-get` accepts hooks such as `APT::Update::Pre-Invoke`.
- `sudo dpkg` runs arbitrary package maintainer scripts.
- `sudo make` and `sudo tar` are documented GTFOBins primitives.
- `snapmanager` can install files into `/etc/systemd/system` and start
  `snapcast-radio-*.service` or `snapclient-manager-*.service`.

Treat a compromise of this process, or of a web admin account, as a compromise
of the host.

**Generated units:** radio and snapclient units run as the unprivileged
`snapaudio` account (primary group `audio`), so `ffmpeg` and `snapclient` do not
process remote data as root. A radio unit's `ExecStartPre` keeps root through
systemd's `+` prefix, because it may need to recreate `/run/snapcast-manager`
before `snapmanager.service` starts; that line is generated and contains no
user-supplied text. Units with a custom `ExecStart` are not migrated, keep running
as root, and are logged at startup until `User=` is set manually.

**Raw editor:** the raw radio unit editor rejects changes to `ExecStart*`,
`ExecStop*`, `ExecReload`, `ExecCondition`, `User`, `Group`, `DynamicUser`,
`SupplementaryGroups`, `Environment*`, `PAMName` and `AmbientCapabilities`. This
prevents mistakes. It is not a security boundary, for the reasons above.

### CamillaDSP (per-output DSP)

Turning DSP on for an output adds these pieces; none of them gives
`snapmanager` anything it could not already do:

- **The binary** is downloaded from the CamillaDSP GitHub releases
  (`HEnquist/camilladsp`, 4.x only) with the existing `wget` grant, checked
  against the SHA-256 digest GitHub lists for the asset when it lists one,
  and copied to `/usr/local/bin/camilladsp` with the existing `cp`/`chmod`
  grants. When GitHub lists no digest the download is trusted on HTTPS
  alone, as the other package installs are.
- **`snd-aloop`**: one new sudoers line allows exactly
  `modprobe snd-aloop` (no other module, no options on the command line).
  The module options and boot-time load are files under
  `/etc/modprobe.d/` and `/etc/modules-load.d/`, written with the existing
  `cp`/`chmod` grants (`installPrivilegedFile()`). The options file is
  skipped when another file there already sets `snd-aloop` options.
- **The units** (`snapclient-manager-<id>-dsp.service`) run as
  `snapaudio:audio` like the snapclient units, with the same systemd
  sandboxing, and are covered by the existing
  `snapclient-manager-*.service` systemctl glob. Their configs live in
  `/etc/snapclient-manager/dsp/`, inside the existing backup.
- **The CamillaDSP WebSocket** listens on `127.0.0.1` only (ports
  18740–18747) and has no authentication of its own: any local process can
  change the DSP's volume, mute or config through it. That is the same
  trust boundary as the snapserver JSON-RPC port. The manager's own API in
  front of it (`/api/dsp/*`) requires the usual login.
- **Generated configs** come only from validated numbers and enums (zod,
  `server/src/dsp/schema.ts`); the only free text in them is the instance
  name in the `title` field, written as a JSON string (the config file is
  JSON, which is valid YAML), so it cannot break out of that field. Every
  config is run through `camilladsp --check` before it is written.

### The systemd sandbox (`snapmanager.service`'s own unit)

```
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/opt/snapcast-manager/data /opt/snapcast-manager/server/snapshots /run /etc /var /usr /etc/snapserver.conf /etc/snapserver.conf.base /etc/snapserver.conf.bak /etc/snapserver.conf.d /etc/snapcast-manager /var/lib/snapcast-manager/scripts /var/backups/snapmanager /etc/mpd.conf /var/lib/mpd /etc/systemd/system /etc/default/snapclient /etc/snapclient-manager /var/lib/snapserver /etc/apt/keyrings /etc/apt/sources.list.d /usr/share/snapserver/snap-ctrl /var/lib/dpkg /var/cache/apt /var/lib/apt/lists /usr/local/bin /usr/bin /etc/passwd /etc/group /etc/shadow /etc/gshadow
```

The last three groups above (`/var/lib/dpkg /var/cache/apt /var/lib/apt/lists`,
`/usr/local/bin /usr/bin`, `/etc/passwd /etc/group /etc/shadow /etc/gshadow`)
were added in a post-Task-16 fix pass -- see "Fix-pass additions (post-Task-16
review)" below for the reasoning behind each. `/etc`, `/var`, `/usr`, and
`/run` wholesale were added in a later, post-Task-65 fix pass -- see
"`ReadWritePaths=` widened to `/etc`/`/var`/`/usr`/`/run` (post-Task-65 fix
pass)" below; every other, narrower entry in the line above predates that
change and is now redundant (fully covered by these four) but is left in
place for its own historical
reasoning and because it doesn't hurt to keep it.

**`NoNewPrivileges=yes` was REMOVED from this unit by Task 65** (container
integration tests) after being confirmed, for real, to make this entire
sudo-based privilege model non-functional: `NoNewPrivileges=yes` disables
the effect of the setuid bit (and file capabilities) for every process in
the unit's tree, which prevents `sudo` itself from escalating at all --
`runuser -u snapmanager -- sudo -n true` returned exit code 1 from inside a
real running instance of the (then-)hardened unit, regardless of what
`/etc/sudoers.d/snapcast-manager` grants. Since literally every privileged
operation this app performs (package install/update/uninstall, systemd
unit control, every `installPrivilegedFile()` config write) goes through
`sudo`, this was not an extra hardening layer stacked on top of the
privilege model below -- it silently broke it entirely. This had never
been caught before Task 65 because the "real-hardware validation
checklist" a few paragraphs below (added by Task 16, and explicitly
flagged there as REQUIRED before production use) had never actually been
run until Task 65's real, systemd-PID-1 container verification.
`NoNewPrivileges=yes` and sudo-based elevation are fundamentally
incompatible -- there is no narrower flag that keeps one while allowing
the other. The only way to reintroduce it would be replacing `sudo`
entirely with a non-setuid elevation mechanism (e.g. a small root-owned
helper process reached over a Unix socket, or systemd's own
`AmbientCapabilities=`/`CapabilityBoundingSet=` in place of full root
escalation) -- a materially larger architectural change, left as a
disclosed, explicit follow-up rather than attempted as part of that task.
See `.superpowers/sdd/task-65-report.md` for the full account.

`ProtectSystem=strict` makes the ENTIRE filesystem read-only to this
process except `/dev`, `/proc`, `/sys`, and the paths explicitly listed in
`ReadWritePaths=`. This applies at the mount-namespace level, so it also
binds child processes spawned via `sudo`. It limits accidental writes and
some exploit paths. It is not a containment layer: `/etc`, `/var`, `/usr` and `/run` are writable, and a
unit started through systemd runs outside this namespace, as "Root equivalence"
explains.

### Package-management is intentionally NOT narrowly restricted -- read this carefully

`apt-get` and `dpkg` are granted broadly (no argument wildcarding) in the
sudoers file, and this is a deliberate, accepted limitation, not an
oversight:

1. `apt-get install <path-to-local.deb>` runs that package's arbitrary
   root-executed `postinst` script. A wildcard like `apt-get install -y *`
   cannot distinguish "a real Debian package name" from "a path to an
   attacker-planted local `.deb`", because sudoers pattern-matches the
   command **line**, not semantic argument types.
2. This app's own legitimate purpose includes installing arbitrary
   downloaded packages -- `executeDebUpdate()` in
   `server/src/services/system.ts` genuinely does `dpkg -i <downloaded-file>`
   as part of normal "update snapserver/snapclient from GitHub" operation.
   There is no sudoers-level way to distinguish "a `.deb` this app
   downloaded from GitHub" from "a `.deb` an attacker planted" -- the real
   mitigation for that risk is the existing TLS-certificate validation +
   minimal size check (already shipped), and the still-outstanding future
   work of full artifact signature verification (explicitly out of scope
   here, as it was when first flagged during the download-pipeline
   hardening work).
3. **Therefore, these grants do not contain a compromised `snapmanager`
   process.** They are not the only route to root, as "Root equivalence" above
   explains: package management is one of several. Do not read the sudoers file
   as root containment of any kind.

### `make` is a separate, disclosed GTFOBins-class risk (fix-pass addition)

`/usr/bin/make` is granted broadly (no argument wildcarding), and this is a
**different risk category** from the `apt-get`/`dpkg` `.deb`-ambiguity
problem documented above, not the same one restated:

- `make` is a documented [GTFOBins](https://gtfobins.github.io/gtfobins/make/)
  arbitrary-code-execution primitive: `sudo make -s --eval='x:\n\t/bin/sh'`
  (or any Makefile with a rule that shells out) grants a full root shell to
  anyone who can run `sudo make` from a directory containing (or pointing
  `-C`/`-f` at) a controllable Makefile. Sudoers pattern-matches the command
  **line**, so it cannot restrict `make` to a specific working directory or
  inspect a Makefile's contents.
- It is granted anyway because `server/scripts/install-shairport-sync.sh`
  genuinely needs to build third-party source: `make install` (twice, for
  `nqptp` and `shairport-sync`) against a Makefile generated by
  `autoreconf`/`./configure` from freshly cloned, unpinned upstream source.
  There is no narrower sudoers-level alternative that still allows this.
- As a mitigation (not a fix), the script's own `make`/`make install`
  invocations were hardened in the same fix pass to pass `-C <build-dir>`
  explicitly rather than relying on the script's `cd`, removing the
  script's own dependency on ambient CWD state. This does **not** close the
  underlying gap -- sudoers still cannot pin the `-C` argument's value
  itself, so a compromised process that can still influence what ends up in
  `/tmp/nqptp-build` or `/tmp/shairport-sync-build` before `sudo make
  install` runs retains the same root-shell primitive.
- This is an **accepted, disclosed limitation** of this design, exactly
  like the apt-get/dpkg gap above -- it exists because
  `install-shairport-sync.sh` genuinely needs to build third-party source,
  and it is not fixed further in this task.

### `ReadWritePaths=` widened to `/etc`/`/var`/`/usr`/`/run` (post-Task-65 fix pass)

Found while verifying the missing-`/usr/bin/tar`-sudoers-grant fix (below)
end-to-end against a real hardened container: the narrowly-enumerated
`ReadWritePaths=` entry list (everything except the four directories named
in this section's own heading) only ever covered paths THIS APP ITSELF
writes directly (its own data dir, its own generated config files/units). It
never covered a REAL `apt-get install`/`apt-get install --only-upgrade` of a
package with actual library dependencies -- confirmed for real, in two
separate rounds: (1) installing `mpd` failed with `Read-only file system`
while dpkg unpacked `/usr/lib/<arch-triplet>/liburing.so.2.3`,
`/usr/share/doc/libjs-jquery`, and similar paths that were never in the old
list at all; (2) after widening to `/etc`/`/var`/`/usr` fixed that, the SAME
`apt-get install mpd` still failed one layer deeper, this time inside mpd's
own postinst script (`adduser --system mpd` failing with `could not open
lock file /run/adduser!`) -- `/run` (beyond the already-listed
`/run/snapcast-manager`) had the identical gap.

This is not specific to `mpd`. `mympd` (`installMympd()`), `ffmpeg` (the
generic `apt` fallback in `installPackage()`), and `node`/`gpg`
(`updateNodeJs()`) all install real packages through the exact same
`platform/apt.ts` `install()`/`upgrade()` code path, and a package's dpkg
postinst script (and its TRANSITIVE dependencies' postinst scripts) can
write to essentially unpredictable paths -- installing `mpd` was also seen
to touch `/etc/apache2` via a documentation-only transitive dependency
(`javascript-common`), a path with zero direct connection to mpd itself.
There is no finite, enumerable path list that stays correct for arbitrary
future Debian packages this app's own package-management feature is
explicitly designed to install.

Given that, and given this file's own "Package-management is intentionally
NOT narrowly restricted" section above already establishes that
`apt-get`/`dpkg` carry broad, unrestricted-argument NOPASSWD sudo access
(so a real dpkg postinst script already runs arbitrary root code today,
regardless of this mount-namespace boundary), widening `ReadWritePaths=` to
`/etc`, `/var`, `/usr`, and `/run` wholesale is the honest acknowledgment of
that SAME existing trade-off, not a new one: `ProtectSystem=strict` still
keeps writes away from `/boot`, `/root` and `/home` for this process and its
direct children, but it does not contain a compromised `snapmanager` process,
because `cp` and `chmod` into `/etc` already reach root. What changes is that
a REAL
`apt-get install`/`dpkg` invocation (already fully trusted with root via
sudoers) can now actually write where its own packages, and their postinst
scripts, need to write. `/boot`, `/root`, `/home`, and the API filesystems
(`/dev`, `/proc`, `/sys`) remain read-only/inaccessible as before -- this
widening is scoped to exactly the four top-level directories a normal
Debian package install needs, not the entire root filesystem.

**Also found in the same round of live verification, fixed alongside this:**
a real `apt-get install mpd` still failed even with (1) and (2) above both
fixed -- this time hanging on `dpkg`'s own interactive conffile prompt for
`/etc/mpd.conf` (`scripts/install.sh` pre-touches it as an empty placeholder
before the unit's first start, which makes dpkg treat it as "modified
locally" on the package's first real install), with no TTY to answer it:
`dpkg: error processing package mpd (--configure): end of file on stdin at
conffile prompt`. This is NOT a `ReadWritePaths=`/sandbox issue -- it's
`platform/apt.ts`'s `install()`/`upgrade()` never having set
`DEBIAN_FRONTEND=noninteractive` or a dpkg conffile policy at all. Fixed
there directly: `install()` now passes `--force-confnew` (the "existing"
file at first-install time is only the empty placeholder, nothing worth
preserving), `upgrade()` passes `--force-confdef --force-confold` (preserve
real admin-edited config on a later upgrade, matching
`services/system.ts`'s existing `aptGetInstallFix()` choice) -- see
`platform/apt.ts`'s own `dpkgConfflictArgs()`/`aptGetNonInteractive()`
docstring for the full account.

### `tar` is a separate, disclosed GTFOBins-class risk (post-Task-65 fix pass)

`/usr/bin/tar` was **missing entirely** from the sudoers grant until this fix
pass, even though `server/src/services/backup.ts`'s `BackupService` has
always shelled out to `sudo tar czf ...` (`createPreUpdateBackup()`) and
`sudo tar -xPzf ...` (`restoreBackup()`) via its `privileged()` helper,
against the root-owned `/var/backups/snapmanager` directory. On a real
hardened install this meant every pre-update/pre-install backup and every
restore silently failed with `sudo: a password is required` -- found during
Task 65's container integration testing, disclosed there as a known,
not-yet-fixed gap, and closed in this pass by adding `/usr/bin/tar` to the
grant.

Like `make` above, this is a **different risk category** from the
`apt-get`/`dpkg` `.deb`-ambiguity problem, not the same one restated:

- `tar` is a documented [GTFOBins](https://gtfobins.github.io/gtfobins/tar/)
  arbitrary-code-execution primitive: `sudo tar --checkpoint=1
  --checkpoint-action=exec=/bin/sh -cf /dev/null /dev/null` grants a full
  root shell to anyone who can invoke `sudo tar` with attacker-chosen
  arguments.
- It is granted anyway because `createPreUpdateBackup()`/`restoreBackup()`
  are `backup.ts`'s only privileged code paths and both genuinely need it.
  There is no narrower sudoers-level alternative: the archive command's
  trailing argument list is a dynamic, existing-files-only source list this
  app builds itself (`collectSources()`/`resolveExistingSources()`), and
  `restoreBackup()`/`deleteBackup()` are already guarded by the
  `/^pre-[a-z\-]+-\d{8}-\d{6}\.tar\.gz$/` filename regex in `backup.ts` --
  but sudoers pattern-matches the command **line**, not semantic argument
  types or call-site provenance, so it cannot distinguish "this app's own
  generated `tar` invocation" from "a compromised `snapmanager` process
  invoking `tar` with `--checkpoint-action=exec=...`".
- This is an **accepted, disclosed limitation** of this design, exactly
  like the `apt-get`/`dpkg` and `make` gaps above -- not fixed further in
  this pass.

### `restoreBackup()` stages through `cp`, not an in-place `tar -xPzf` (post-Task-65 fix pass)

Also found while verifying the `tar` sudoers fix end-to-end:
`server/src/services/backup.ts`'s `restoreBackup()` used to run a direct,
in-place `sudo tar -xPzf <archive>`. Confirmed for real against a hardened
container, this fails for any archive member that is granted
INDIVIDUALLY in `ReadWritePaths=` rather than via its containing directory
(e.g. `/etc/mpd.conf`, `/etc/snapserver.conf` and its `.base`/`.bak`
siblings -- their containing directory, `/etc` itself, deliberately stayed
read-only before the widening above): GNU tar's default overwrite behavior
`unlink()`s the existing destination before recreating it, which needs
write permission on the file's PARENT DIRECTORY, not just the file itself.
The real error was `tar: /etc/mpd.conf: Cannot open: File exists` (or
`Read-only file system` with `--overwrite`, which skips the confirmation
prompt but attempts the same unlink-based open). `restoreBackup()` now
extracts into a private staging directory under `/var/backups/snapmanager`
(already fully read-write) and then runs `sudo cp -r -T <staged> /`, which
truncates each already-existing destination file in place instead of
unlinking it -- exactly the technique `platform/files.ts`'s
`installPrivilegedFile()` already relies on for the identical reason (see
its own post-Task-24 note above). This widened `ReadWritePaths=` fix pass
means the specific failure this worked around (individually-granted files
under `/etc`) is now moot going forward -- `/etc` itself is read-write --
but the staging-based restore is left in place anyway: it is strictly safer
(never attempts to unlink/recreate anything outside the archive's own
already-existing members) and does not depend on `/etc`/`/var`/`/usr`
staying wholesale-writable if that widening is ever narrowed back down.

### Account-database write access is broad by necessity (fix-pass addition)

`ReadWritePaths=` (above) includes `/etc/passwd /etc/group /etc/shadow
/etc/gshadow`, added in a post-Task-16 fix pass. `sudo` does not create a
new mount namespace, so `useradd`/`groupadd`/`usermod` -- run as `sudo`
children of this `ProtectSystem=strict` unit, whether from
`install-shairport-sync.sh`'s `groupadd -r shairport-sync`/`useradd -r -M
-g shairport-sync ...` or from `executeDebUpdate()`'s `usermod -d
/var/lib/snapserver snapserver` -- need to write the account database
directly, and stay inside this unit's read-only view without this grant.
This is the **same category** of reasoning already applied to
`apt-get`/`dpkg`/`make` above: it is broad by necessity because the
sudoers-granted tools (`useradd`/`groupadd`/`usermod`) themselves already
carry root-equivalent trust once granted at all -- not a new, separate risk
category introduced by this path addition. Architecturally moving user
creation out of the running service (so it never needs this write access at
all) is a larger redesign, deliberately deferred to a follow-up task rather
than attempted in this fix pass.

### Migration for existing (pre-Task-16) installs

Re-running `scripts/install.sh` (interactively or with `-y`) against an
existing install detects a unit file whose `User=` is unset, `root`, or any
value other than `snapmanager`, and migrates it: creates the `snapmanager`
user if missing, `chown`s the install tree and the `/etc` paths listed
above, installs/validates the sudoers file, rewrites the unit with the
hardening directives, and restarts. It is idempotent (a second run against
an already-migrated install performs no writes and no restart) and
transactional against the live unit file: if the new configuration fails to
start, the previous unit file is restored and the service is restarted
under it, rather than being left down.

### Real-hardware validation checklist (REQUIRED before production use)

This entire privilege model was implemented and reasoned about on a macOS
development machine with **no** real `systemd`, `sudo`/`sudoers.d`
semantics, Debian package manager, or matching user/group model to test
against. It compiles, its unit tests pass, `bash -n` and `visudo -c` both
pass, but **none of that proves it works end-to-end on a real target
host.** The following MUST be manually verified on real Debian/Raspberry Pi
OS hardware before this is considered production-ready:

**Update (Task 65):** item 1 below (fresh install completes, service runs
as `snapmanager` not root) and the general "does sudo escalation actually
work under this unit's sandbox" question are now covered by a real,
automated, systemd-PID-1 container test that runs nightly (and can be
triggered on demand) -- see
`.github/workflows/container-integration.yml`,
`scripts/test-container-integration.sh`) -- that test is what caught the
`NoNewPrivileges=yes` bug documented above. Items 2-13 below still exercise
real package installs (mpd, mympd, snapserver/snapclient .deb releases,
shairport-sync build-from-source, snap-ctrl, ALSA hardware) that remain
genuinely real-hardware-only (no audio hardware, and deliberately no real
upstream package installs attempted in CI -- see task-65-report.md) and
are NOT yet automated -- this checklist still applies to those.

1. A fresh install completes end-to-end and the resulting service is
   confirmed running as `snapmanager`, not root
   (`systemctl show snapmanager -p User`, `ps -o user= -p $(pgrep -f dist/index.js)`).
2. Install `mpd` via the UI and confirm it succeeds (package install,
   `mpd.socket`/`mpd.service` control, and `/etc/mpd.conf` (or
   `/var/lib/mpd/mpd.conf`) writes all working under the new user).
3. Install `mympd` via the UI and confirm it succeeds (the
   `/etc/apt/keyrings`, `/etc/apt/sources.list.d` GPG-key/repo-file writes).
4. Install/update `snapclient` and `snapserver` via the GitHub-release
   `.deb` path (`executeDebUpdate()`) and confirm both succeed, including
   the `--clean` reinstall path that removes and recreates
   `/var/lib/snapserver`.
5. Install `shairport-sync` (build-from-source path) and confirm it
   succeeds end-to-end, INCLUDING the script's own internal `sudo`
   calls -- `server/scripts/install-shairport-sync.sh` is invoked directly
   (not itself wrapped in an outer `sudo`), so its internal
   `$SUDO systemctl ...`/`$SUDO apt-get ...` lines are the actual sudo
   calls being tested here, each individually covered by this sudoers
   file's broad tool grants.
6. Install `snap-ctrl` via the UI and confirm the
   `/usr/share/snapserver/snap-ctrl` install (rm -rf/mkdir/cp -rT, all
   sudo'd) succeeds.
7. Edit a pipe source's raw config via the UI (`PUT /:id/config`) and
   confirm the `systemd-analyze verify` + install path works for both a
   `radio` pipe (unit file) and an `mpd` pipe (audio_output block).
8. Confirm ALSA volume control (`alsactl store`) works given
   `snapmanager`'s `audio` group membership.
9. Confirm the migration path correctly converts an existing root-run (or
   arbitrary-user-run) install: stop the service, hand-edit its unit file
   to remove `User=` (or set `User=root`), re-run `install.sh -y`, and
   confirm it ends up running as `snapmanager` with no data loss and no
   extended downtime.
10. Run `visudo -c` on the installed `/etc/sudoers.d/snapcast-manager` and
    confirm no syntax warnings (this was checked at write time; confirm it
    still holds after being copied onto the real host's actual `sudo`
    version).
11. Confirm every binary path referenced in the sudoers file
    (`/usr/bin/systemctl`, `/usr/bin/journalctl`, `/usr/bin/apt-get`,
    `/usr/bin/dpkg`, `/usr/sbin/ss`, `/usr/sbin/alsactl`, `/usr/sbin/useradd`,
    `/usr/sbin/groupadd`, `/usr/sbin/usermod`, etc.) actually resolves to
    that exact absolute path on the target distro/image -- `sudo` matches
    sudoers rules against the RESOLVED absolute path of the command being
    run, not the bare name the application passes, and usr-merge / symlink
    differences between Debian point releases could cause a silent
    mismatch (the grant simply never matches, and the call fails with
    "sudo: a password is required" instead of running).
12. Confirm `sudo DEBIAN_FRONTEND=noninteractive apt-get install -f ...`
    (the `dpkg -i` dependency-fix fallback in `aptGetInstallFix()`) is not
    rejected by `sudo`'s `env_reset` policy despite the
    `Defaults:snapmanager env_keep += "DEBIAN_FRONTEND"` line added for it.
13. Confirm a host with `Defaults requiretty` set globally does not block
    this service's `sudo` calls despite the
    `Defaults:snapmanager !requiretty` line added for it (this daemon never
    has a controlling TTY).
14. Confirm no feature silently broke that this task's grep pass may have
    missed. In particular: install/update Node.js via the UI and confirm
    it succeeds end-to-end on a migrated (non-root `snapmanager`) install.
    `updateNodeJs()` (`server/src/services/system.ts`) formerly piped a
    remotely-fetched NodeSource setup script into `sudo -E bash -` via
    stdin -- a general-purpose-shell-wildcard hole this design explicitly
    forbids, which this task's sudoers file deliberately did not grant, so
    the feature failed outright on a migrated install. Task 17 replaced
    that with NodeSource's own APT-repo method (native `fetch()` for the
    GPG key, `dearmorGpgKey()`, `installPrivilegedFile()` for the keyring +
    source-list files, `apt.update()`/`apt.install()`), mirroring
    `installMympd()`'s already-shipped pattern -- zero new sudoers surface
    was needed. Confirm the installed keyring (`/etc/apt/keyrings/nodesource.gpg`)
    and source-list entry (`/etc/apt/sources.list.d/nodesource.list`) are
    present and correct, and that `apt-get install -y nodejs` actually
    installs the requested major version.
15. Confirm a radio pipe and a snapclient instance work under `snapaudio`: audio
    plays end to end, `ps -o user= -C ffmpeg` and `ps -o user= -C snapclient`
    report `snapaudio`, and a reboot recreates the FIFO. Include a host running
    PipeWire or PulseAudio if snapclient targets it.
