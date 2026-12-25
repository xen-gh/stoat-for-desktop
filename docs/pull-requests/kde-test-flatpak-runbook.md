# Flatpak test runbook — KDE Plasma (Bazzite) PTT branch

How to build and test `f/ptt-kde` on a second Bazzite KDE machine (rpm-ostree,
no system Node toolchain).

## 1. Build (done on the source machine)

The bundle is produced with Electron Forge's `MakerFlatpak` inside the
`org.flatpak.Builder` flatpak (the only supported way to build Flatpaks on an
immutable Fedora host — it ships `flatpak-builder` + `eu-strip`).

```sh
flatpak install -y --user flathub org.flatpak.Builder \
  org.electronjs.Electron2.BaseApp/x86_64/stable \
  org.freedesktop.Sdk/x86_64/25.08 org.freedesktop.Platform/x86_64/25.08

flatpak run --command=bash org.flatpak.Builder -c '
  cd ~/stoat-for-desktop
  export PATH=$HOME/.local/share/stoat-toolchain/node-v22.14.0-linux-x64/bin:$PATH
  # FLATPAK_USER_DIR: makes the user-installed SDK/BaseApp visible to the
  # nested flatpak-builder (system install on Bazzite has Platform only).
  # TMPDIR: flatpak-builder needs its build/state dirs on the home
  # filesystem — /tmp (tmpfs) breaks rofiles-fuse and runtime resolution
  # inside the Builder sandbox. Must be OUTSIDE the repo dir.
  export FLATPAK_USER_DIR=$HOME/.local/share/flatpak
  export TMPDIR=$HOME/stoat-build-tmp
  exec ./node_modules/.bin/electron-forge make --platform linux --targets=flatpak
'
```

Prerequisite in the repo tree: `web-dist/` must exist (extraResource). For a
server-forced test build a placeholder `web-dist/index.html` is enough — it's
gitignored either way. (If you want the real bundled web client instead, copy
a `stoat-for-web` build into `web-dist/` before running `make` and drop the
`--force-server` flag from the steps below.)

Output: `out/make/flatpak/x86_64/chat.stoat.StoatDesktop_stable_x86_64.flatpak`

## 2. Install (on the test machine)

Copy the single `.flatpak` bundle (USB / scp / rsync), then:

```sh
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./chat.stoat.StoatDesktop_stable_x86_64.flatpak
```

The runtime deps (`org.electronjs.Electron2.BaseApp`, Platform 25.08) are
pulled from Flathub automatically.

## 3. Run

No web client is bundled in this test build, so force a server:

```sh
flatpak run chat.stoat.StoatDesktop --force-server https://<your-server>/
```

## 4. PTT verification notes

- App id resolves to **`chat.stoat.StoatDesktop`** in packaged runs (dev runs
  inherited `ai.opencode.opencode`).
- The manifest must contain `--socket=session-bus` (added in this branch);
  verify with:
  `flatpak run --command=sh chat.stoat.StoatDesktop -c 'busctl --user list-names | grep -c portal'`
  or check the deployed manifest:
  `cat ~/.local/share/flatpak/exports/share/app/chat.stoat.StoatDesktop.desktop`
  (manifest itself: `~/.var/app/chat.stoat.StoatDesktop` presence +
  `flatpak info chat.stoat.StoatDesktop`).
- First bind of each new trigger id (`ptt_shift_v`, …) shows one Plasma
  "approve shortcut" dialog (one OK click). KDE then reports the real
  trigger back; watch for `[PTT]` log lines.
- Check `System Settings → Shortcuts` for the registered `chat.stoat.StoatDesktop`
  entries, and confirm persistence across reboot.
