# PR: Wayland push-to-talk on KDE Plasma

Branch: `f/ptt-kde` (on top of `f/ptt-wayland` / GNOME portal work).
Scope: make the existing xdg-desktop-portal GlobalShortcuts PTT path work
correctly on KDE Plasma, keep GNOME and X11/keyspy behavior untouched, and
expose portal diagnostics to the paired web client.

## What changed

- `src/constants.ts` — `desktopEnvironment` / `isKde` helpers (normalized
  `XDG_CURRENT_DESKTOP` / `XDG_SESSION_DESKTOP`). No new backend gate:
  `isWayland` stays the only one; KDE differences are data-driven.
- `src/native/waylandShortcuts.ts`
  - `syncPortalShortcuts()` now returns `PortalSyncResult { bound, triggers }`.
    KDE's BindShortcuts response echoes every shortcut with the trigger the
    compositor **actually** assigned (`trigger_description`; `""` = registered
    but unassigned). GNOME's reply shape yields an empty map.
  - `portalTriggerMatchesKeybind()` canonicalizes KDE's human-readable trigger
    text vs. the requested keybind so grab-tracking reflects reality, not the
    request.
  - Signal router handles KDE's `ShortcutsChanged` (`o@a(sa{sv})` on the portal
    path, validated against the live session handle) → `onShortcutsChanged`.
  - `listPortalShortcuts()` (`ListShortcuts`, request-style response
    `{ shortcuts: a(sa{sv}) }`) and `openPortalShortcutSettings()`
    (`ConfigureShortcuts`, opens System Settings → Global Shortcuts for our
    component).
  - CapsLock: `Caps_Lock` stays in `KEYSYM_MAP` on purpose — KDE parses
    `preferred_trigger` via `xkb_keysym_from_name` (case-insensitive), so the
    KDE dialog proposes Caps Lock pre-filled and hold mode works.
- `src/native/pushToTalk.ts`
  - `portalGrabbedKeybindIds` is recomputed from trigger echoes (bind +
    `ShortcutsChanged` + status refresh), falling back to the keysym
    heuristic when the map is empty (GNOME shape).
  - `handlePortalShortcutsChanged()` logs user re-assignments/clears made in
    System Settings and fixes which keybinds may suppress `before-input-event`.
  - Relay tripwire: first `Activated` logs "✓ Portal relay confirmed";
    `signalsSeen` counter exposed through status.
  - New IPC (invoke): `push-to-talk-portal-status`,
    `push-to-talk-open-shortcut-settings`.
- `src/world/pushToTalk.ts` (preload bridge): `pushToTalk.getPortalStatus()`,
  `pushToTalk.openShortcutSettings()`. UI rendering of these is the web
  client's responsibility (`Trifall/stoat-for-web`), out of scope here.
- `forge.config.ts` — Flatpak `--socket=session-bus` so the sandbox can reach
  the portal. **Unverified in a packaged build.**
- `fork-changes.md` §2.7/§2.9/§6.2 updated with the KDE semantics and
  invariants.

## What was deliberately NOT done

- No session warm-up workaround: probes on Plasma 6.8.4 showed a silent
  re-bind into a fresh session works because kglobalaccel persists bindings by
  shortcut id; only the first registration per new shortcut id costs one OK
  click in KDE's approval dialog.
- No stable/reusable shortcut ids: trigger-derived ids (`ptt_<keybind id>`)
  are kept; the one OK click per new id is an accepted tradeoff.
- No settings-UI in this repo (it has none; the voice UI lives in the web
  client fork).

## Evidence

- Wire-level probes on the target host (Plasma 6.8.4, portal 1.22.1):
  approval dialog flow, `trigger_description` echoes (`"Ctrl+Shift+F9"`,
  `"CapsLock"`, `""`), deny → registered-with-empty-keys, `ShortcutsChanged`
  after System Settings edit, `ConfigureShortcuts` opening the KCM, and a
  CapsLock hold-mode session with 52 clean Activated/Deactivated pairs.
- Probe artifacts cleaned up afterwards (`kglobalshortcutsrc` back to no
  `[ai.opencode.opencode]` section).

## Testing still required (manual)

- In-app KDE matrix: hold/toggle × focused/unfocused; deny dialog → focused
  fallback still works; key-conflict rejection; System Settings edit while the
  app runs (`ShortcutsChanged` log + still working); reboot persistence;
  portal restart fail-closed.
- GNOME regression smoke (the §2.9 checklist in fork-changes.md).
- X11/keyspy regression via `pnpm start:x11` on an X session.
- Flatpak build with `--socket=session-bus`: portal registration from inside
  the sandbox (and note the xdp 1.22.1 app-id requirement).
