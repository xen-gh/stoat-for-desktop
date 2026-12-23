/* eslint-disable @typescript-eslint/no-explicit-any */
// Wayland global shortcut support via the xdg-desktop-portal GlobalShortcuts API.
//
// On native Wayland compositors, X11-based global key listeners (keyspy) can never
// see global shortcuts, so we register push-to-talk keybinds with the desktop
// portal instead. The portal grants the grab through a user-visible dialog and
// then emits Activated/Deactivated signals per shortcut press/release, which
// pushToTalk.ts feeds into the same hold/toggle state machine as keyspy events.
//
// This module owns the D-Bus connection, portal session, and binding lifecycle.
// It never touches PTT state itself: it reports events through callbacks.
import * as dbus from "@homebridge/dbus-native";
import { MessageBus } from "@homebridge/dbus-native";
import dbusConstants from "@homebridge/dbus-native/lib/constants";
import { randomUUID } from "node:crypto";
import EventEmitter from "node:events";

import { app } from "electron";

const PORTAL_DESTINATION = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const GLOBAL_SHORTCUTS_INTERFACE = "org.freedesktop.portal.GlobalShortcuts";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const DBUS_INTERFACE = "org.freedesktop.DBus";

// Must match app.setDesktopName() and the Flatpak app ID so the portal can
// associate the session with our application identity.
const DESKTOP_APP_ID = "chat.stoat.StoatDesktop";

const MAX_PORTAL_RESTART_ATTEMPTS = 5;
const PORTAL_RESTART_DELAY_MS = 2000;
// CreateSession has no UI and should reply immediately; the bind Response waits
// on a user-facing authorization dialog, so it gets a very generous guard only.
const SESSION_RESPONSE_TIMEOUT_MS = 15000;
const BIND_RESPONSE_TIMEOUT_MS = 10 * 60 * 1000;

type RuntimeMessageBus = MessageBus & {
  addMatch(
    match: string,
    callback: (error: Error | null, result?: unknown) => void,
  ): void;
  removeMatch(
    match: string,
    callback?: (error: Error | null, result?: unknown) => void,
  ): void;
  mangle(path: string, iface: string, member: string): string;
  signals: EventEmitter;
  connection: EventEmitter & { removeAllListeners?: () => void };
  name?: string;
};

interface PortalKeybindInput {
  id: string;
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

export interface PortalShortcut {
  shortcutId: string;
  preferredTrigger: string;
  description: string;
}

export interface PortalShortcutHandlers {
  onActivated: (shortcutId: string) => void;
  onDeactivated: (shortcutId: string) => void;
  onConnectionLost: (reason: string) => void;
}

// Mirrors pushToTalk.ts: electron-forge start does not set NODE_ENV, so also
// log whenever the app is unpackaged, otherwise portal failures are invisible.
function waylandLog(...args: unknown[]) {
  if (process.env.NODE_ENV === "development" || !app.isPackaged) {
    console.log("[PTT-Wayland]", ...args);
  }
}

let runtimeBus: RuntimeMessageBus | null = null;
let busSender = ""; // sender-encoded unique bus name, e.g. ":1.42" -> "1_42"
let busHandshakeComplete = false;
let sessionHandle: string | null = null;
let boundSignature: string | null = null;
let lastShortcuts: PortalShortcut[] | null = null;
let handlers: PortalShortcutHandlers | null = null;
let bindInFlight: Promise<boolean> | null = null;
let generation = 0;
let portalRestartAttempts = 0;
let portalRestartTimeout: NodeJS.Timeout | null = null;
let isPortalRestarting = false;
let isPortalIntentionallyStopped = false;

function token(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function shortcutsSignature(shortcuts: PortalShortcut[]): string {
  return shortcuts
    .map((s) => `${s.shortcutId}=${s.preferredTrigger}`)
    .join(",");
}

// dbus-native unmarshals D-Bus variants as [signatureObject, [value]] and
// dict options as arrays of [key, variant] entries. Values can therefore be
// deeply nested; unwrap from the tail until a scalar is reached.
function unwrapScalar(value: unknown): unknown {
  let current = value;
  while (Array.isArray(current)) {
    if (current.length === 0) return undefined;
    current = current[current.length - 1];
  }
  return current;
}

// dbus-native encodes dictionaries as arrays of [key, variant] entries in some
// code paths and as plain objects in others. Handle both.
function extractStringProperty(
  results: unknown,
  key: string,
): string | undefined {
  if (Array.isArray(results)) {
    for (const entry of results) {
      if (Array.isArray(entry) && entry[0] === key) {
        const value = unwrapScalar(entry[1]);
        if (typeof value === "string") return value;
      }
    }
    return undefined;
  }

  if (results && typeof results === "object") {
    const value = unwrapScalar((results as Record<string, unknown>)[key]);
    if (typeof value === "string") return value;
  }

  return undefined;
}

function extractNumberProperty(value: unknown): number | undefined {
  const unwrapped = unwrapScalar(value);
  return typeof unwrapped === "number" ? unwrapped : undefined;
}

/**
 * Build the stable portal shortcut ID for a parsed keybind. IDs must stay
 * stable across rebinds so Activated/Deactivated signals can be mapped back.
 */
export function portalShortcutIdFor(keybind: PortalKeybindInput): string {
  return `ptt_${keybind.id.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase()}`;
}

const KEYSYM_MAP: Record<string, string> = {
  space: "space",
  capslock: "Caps_Lock",
  caps_lock: "Caps_Lock",
  tab: "Tab",
  enter: "Return",
  return: "Return",
  escape: "Escape",
  esc: "Escape",
  backspace: "BackSpace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  printscreen: "Print",
  ";": "semicolon",
  ",": "comma",
  ".": "period",
  "-": "minus",
  "=": "equal",
  "/": "slash",
  "`": "grave",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  "'": "apostrophe",
};

function keyToKeysym(key: string): string | null {
  if (KEYSYM_MAP[key]) return KEYSYM_MAP[key];
  if (/^[a-z0-9]$/.test(key)) return key;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return key.toUpperCase();
  return null;
}

/**
 * Convert a parsed keybind into the GlobalShortcuts v2 preferred_trigger
 * format: "[MODIFIER+[MODIFIER+...]]XKB-keysym" (e.g. "SHIFT+space").
 * Returns null if the key cannot be represented as an XKB keysym.
 */
export function keybindToPreferredTrigger(
  keybind: PortalKeybindInput,
): string | null {
  const keysym = keyToKeysym(keybind.key);
  if (!keysym) return null;

  const modifiers: string[] = [];
  if (keybind.ctrl) modifiers.push("CTRL");
  if (keybind.alt) modifiers.push("ALT");
  if (keybind.shift) modifiers.push("SHIFT");
  if (keybind.meta) modifiers.push("SUPER");

  return [...modifiers, keysym].join("+");
}

export function keybindsToPortalShortcuts(
  keybinds: PortalKeybindInput[],
): PortalShortcut[] {
  const shortcuts: PortalShortcut[] = [];
  const seenTriggers = new Set<string>();

  for (const keybind of keybinds) {
    const preferredTrigger = keybindToPreferredTrigger(keybind);
    if (!preferredTrigger) {
      waylandLog(
        `Keybind "${keybind.id}" cannot be represented as an XKB trigger; ` +
          "the portal authorization dialog can still assign it manually.",
      );
    }

    const trigger = preferredTrigger || "";
    if (trigger && seenTriggers.has(trigger)) {
      waylandLog(`Skipping duplicate trigger "${trigger}" for "${keybind.id}"`);
      continue;
    }
    if (trigger) seenTriggers.add(trigger);

    shortcuts.push({
      shortcutId: portalShortcutIdFor(keybind),
      preferredTrigger: trigger,
      description: "Stoat push to talk",
    });
  }

  return shortcuts;
}

// ---------------------------------------------------------------------------
// D-Bus plumbing
// ---------------------------------------------------------------------------

// Detach every listener and close the socket of ONE specific bus without
// touching module globals. Callers that captured an older bus (e.g. an
// unregisters's closePortalShortcuts immediately followed by a re-register)
// must never run the global teardown, because by then runtimeBus may point
// at a brand-new connection: destroying it mid-Hello stalls registration for
// the full handshake timeout on every attempt.
function destroyBus(
  targetBus: RuntimeMessageBus,
  handshakeComplete: boolean,
): void {
  try {
    // dbus-native exposes the low-level socket wrapper as bus.connection;
    // it is an EventEmitter with end(), while the MessageBus itself is not.
    const connection = targetBus.connection as EventEmitter & {
      end?: () => void;
      stream?: { destroy?: () => void };
    };
    connection.removeAllListeners?.();
    // dbus-native forwards stream errors onto the connection, and ending a
    // connection mid-handshake makes its auth phase write-after-end. An
    // 'error' event without a listener is an uncaught exception that kills
    // the app, so a permanent sink must be attached before we close it.
    connection.on?.("error", () => undefined);
    if (handshakeComplete) {
      connection.end?.();
    } else {
      // Never end() a stream whose auth handshake is still pending: the
      // queued auth write would hit an ended stream. Destroy instead; the
      // failure surfaces through the sink above.
      connection.stream?.destroy?.();
    }
  } catch {
    /* ignore */
  }
}

function teardownBus(): void {
  const currentBus = runtimeBus;
  const handshakeComplete = busHandshakeComplete;
  runtimeBus = null;
  busSender = "";
  busHandshakeComplete = false;
  sessionHandle = null;
  boundSignature = null;
  if (!currentBus) return;

  destroyBus(currentBus, handshakeComplete);
}

// Portal request paths are built from the unique bus name (Hello reply), so
// Hello must succeed before creating sessions. It is sent manually because
// the bus is created with direct: true: dbus-native's automatic Hello
// callback does an unguarded `throw` on error replies, which would become an
// uncaught exception in the main process.
// Race any pending D-Bus await against connection failure so dead sockets or
// a restarting portal are detected immediately instead of at timeout.
function connectionFailureSignal(currentBus: RuntimeMessageBus): {
  promise: Promise<never>;
  dispose: () => void;
} {
  let rejectFailure: (err: Error) => void = () => undefined;
  const promise = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  // The race winner may settle long before this rejects; never let it become
  // an unhandled rejection.
  promise.catch(() => undefined);

  const onError = (error: Error) =>
    rejectFailure(new Error(`D-Bus connection failed: ${error.message}`));
  const onEnd = () => rejectFailure(new Error("D-Bus connection closed"));
  currentBus.connection.on("error", onError);
  currentBus.connection.on("end", onEnd);

  return {
    promise,
    dispose: () => {
      currentBus.connection.removeListener("error", onError);
      currentBus.connection.removeListener("end", onEnd);
    },
  };
}

function invokeHello(
  currentBus: RuntimeMessageBus,
  timeoutMs = 5000,
): Promise<string> {
  const core = new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Timed out waiting for D-Bus Hello reply"));
    }, timeoutMs);

    (currentBus as any).invoke(
      {
        destination: "org.freedesktop.DBus",
        path: "/org/freedesktop/DBus",
        interface: DBUS_INTERFACE,
        member: "Hello",
      },
      (error: Error | null, name: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else if (typeof name === "string") resolve(name);
        else reject(new Error("Hello returned no unique bus name"));
      },
    );
  });

  const fail = connectionFailureSignal(currentBus);
  core.catch(() => undefined);
  return Promise.race([core, fail.promise]).finally(() =>
    fail.dispose(),
  ) as Promise<string>;
}

function schedulePortalReconnect(reason: string): void {
  if (isPortalIntentionallyStopped || isPortalRestarting) return;
  if (!lastShortcuts || !handlers) return;

  if (portalRestartAttempts >= MAX_PORTAL_RESTART_ATTEMPTS) {
    waylandLog(
      `✗ Max portal reconnect attempts (${MAX_PORTAL_RESTART_ATTEMPTS}) reached. Giving up.`,
    );
    return;
  }

  portalRestartAttempts++;
  isPortalRestarting = true;
  const delay = PORTAL_RESTART_DELAY_MS + (portalRestartAttempts - 1) * 1000;
  waylandLog(
    `Reconnecting to portal after "${reason}" in ${delay}ms ` +
      `(attempt ${portalRestartAttempts}/${MAX_PORTAL_RESTART_ATTEMPTS})...`,
  );

  if (portalRestartTimeout) clearTimeout(portalRestartTimeout);
  portalRestartTimeout = setTimeout(async () => {
    try {
      const ok = await syncPortalShortcuts(
        lastShortcuts as PortalShortcut[],
        handlers as PortalShortcutHandlers,
      );
      if (ok) waylandLog("✓ Portal connection restored and shortcuts rebound");
    } catch (err: any) {
      waylandLog("Portal reconnect failed:", err?.message || err);
    } finally {
      isPortalRestarting = false;
    }
  }, delay);
}

function handleConnectionLost(reason: string): void {
  if (isPortalIntentionallyStopped) return;
  waylandLog(`Portal connection lost: ${reason}`);

  const hadShortcuts = Boolean(lastShortcuts);
  teardownBus();
  handlers?.onConnectionLost(reason);
  if (hadShortcuts) schedulePortalReconnect(reason);
}

function attachSignalRouter(
  currentBus: RuntimeMessageBus,
  myGeneration: number,
): void {
  currentBus.connection.on("message", (msg: any) => {
    // Never let a handler throw inside the emitter: a synchronous throw here
    // becomes an uncaught exception in the main process.
    try {
      if (myGeneration !== generation) return;

      // Dev-only diagnostic (waylandLog is gated): dump portal-related
      // signals so "portal never emitted" is distinguishable from "router
      // missed it". dbus-native message types are numeric (signal === 4).
      if (
        msg?.type === dbusConstants.messageType.signal &&
        typeof msg.interface === "string" &&
        (msg.interface.startsWith("org.freedesktop.portal") ||
          msg.member === "NameOwnerChanged")
      ) {
        waylandLog(
          "DEBUG signal:",
          JSON.stringify({
            path: msg.path,
            interface: msg.interface,
            member: msg.member,
            body: msg.body,
          }).slice(0, 300),
        );
      }

      // GlobalShortcuts v2 (GNOME) emits Activated/Deactivated on the portal
      // object path with the session handle as body[0]:
      //   Activated(s session, s shortcutId, u time_ms, a{sv} options)
      // Older/other implementations may emit on the session path with the
      // shortcutId first. Handle both, and validate the session either way.
      if (
        msg?.interface === GLOBAL_SHORTCUTS_INTERFACE &&
        sessionHandle &&
        Array.isArray(msg.body)
      ) {
        const onPortalPath = msg.path === PORTAL_PATH;
        const signalSession = onPortalPath ? msg.body[0] : msg.path;
        if (signalSession === sessionHandle) {
          const shortcutId = onPortalPath ? msg.body[1] : msg.body[0];
          if (typeof shortcutId !== "string" || shortcutId === "") return;

          if (msg.member === "Activated") {
            handlers?.onActivated(shortcutId);
          } else if (msg.member === "Deactivated") {
            handlers?.onDeactivated(shortcutId);
          }
          return;
        }
      }

      // Detect xdg-desktop-portal (or the portal backend) restarting: the bus
      // stays alive but the portal name is lost/gained.
      if (
        msg?.interface === DBUS_INTERFACE &&
        msg.member === "NameOwnerChanged" &&
        Array.isArray(msg.body) &&
        msg.body[0] === PORTAL_DESTINATION
      ) {
        const newOwner = msg.body[2];
        if (!newOwner && sessionHandle) {
          handleConnectionLost("portal-service-restarted");
        }
      }
    } catch (err: any) {
      waylandLog("Signal router error:", err?.message || err);
    }
  });
}

const PORTAL_CALL_TIMEOUT_MS = 15000;

function addMatchRule(
  currentBus: RuntimeMessageBus,
  rule: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Timed out waiting for AddMatch reply"));
    }, PORTAL_CALL_TIMEOUT_MS);

    currentBus.addMatch(rule, (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

function waitForRequestResponse(
  currentBus: RuntimeMessageBus,
  requestPath: string,
  timeoutMs: number,
): Promise<[number, unknown]> {
  const matchRule = [
    "type='signal'",
    `sender='${PORTAL_DESTINATION}'`,
    `path='${requestPath}'`,
    `interface='${REQUEST_INTERFACE}'`,
    `member='Response'`,
  ].join(",");

  const core = addMatchRule(currentBus, matchRule).then(
    () =>
      new Promise<[number, unknown]>((resolve, reject) => {
        const signalKey = currentBus.mangle(
          requestPath,
          REQUEST_INTERFACE,
          "Response",
        );

        const timer = setTimeout(() => {
          currentBus.signals.removeListener(signalKey, onResponse);
          reject(new Error(`Request response timed out: ${requestPath}`));
        }, timeoutMs);

        function onResponse(body: [number, unknown]) {
          clearTimeout(timer);
          currentBus.signals.removeListener(signalKey, onResponse);
          resolve(body);
        }

        currentBus.signals.on(signalKey, onResponse);
      }),
  );

  const fail = connectionFailureSignal(currentBus);
  core.catch(() => undefined);
  return Promise.race([core, fail.promise]).finally(() =>
    fail.dispose(),
  ) as Promise<[number, unknown]>;
}

function callPortal(
  currentBus: RuntimeMessageBus,
  member: string,
  path: string,
  iface: string,
  signature: string | undefined,
  body: unknown[],
): Promise<unknown> {
  const core = new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for ${member} reply`));
    }, PORTAL_CALL_TIMEOUT_MS);

    (currentBus as any).invoke(
      {
        destination: PORTAL_DESTINATION,
        path,
        interface: iface,
        member,
        ...(signature ? { signature, body } : { body }),
      },
      (error: Error | null, ...result: unknown[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result.length === 1 ? result[0] : result);
      },
    );
  });

  const fail = connectionFailureSignal(currentBus);
  core.catch(() => undefined);
  return Promise.race([core, fail.promise]).finally(() => fail.dispose());
}

async function connectAndRegister(): Promise<void> {
  if (runtimeBus) return;

  waylandLog("Connecting to session bus...");
  // direct: true skips dbus-native's automatic Hello (its callback throws on
  // error replies); invokeHello() sends Hello ourselves with error handling.
  const sessionBus = (dbus as any).sessionBus({
    timeout: 10000,
    direct: true,
  });
  const currentBus = sessionBus as RuntimeMessageBus;
  busHandshakeComplete = false;

  currentBus.connection.on("error", (error: Error) => {
    waylandLog("D-Bus connection error:", error.message);
    handleConnectionLost(`bus-error: ${error.message}`);
  });
  currentBus.connection.on("end", () => {
    handleConnectionLost("bus-closed");
  });
  currentBus.connection.on("connect", () => {
    busHandshakeComplete = true;
  });

  attachSignalRouter(currentBus, generation);

  runtimeBus = currentBus;

  let uniqueName: string | undefined;
  let lastHelloError: unknown;
  // The very first connect in a session occasionally misses the Hello reply
  // (dbus-native socket race). One bounded in-place retry keeps
  // startup silent instead of burning a reconnect cycle.
  for (let attempt = 0; attempt < 2 && uniqueName === undefined; attempt++) {
    if (attempt > 0) {
      waylandLog(
        `Retrying D-Bus Hello after: ${lastHelloError?.message || lastHelloError}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    try {
      uniqueName = await invokeHello(currentBus);
    } catch (err) {
      lastHelloError = err;
    }
  }
  if (uniqueName === undefined) {
    // Never leave a half-open bus behind: runtimeBus would stay set and every
    // later sync would return at the `if (runtimeBus) return` guard above.
    if (runtimeBus === currentBus) teardownBus();
    throw new Error(
      `D-Bus handshake failed: ${lastHelloError?.message || lastHelloError}`,
    );
  }
  busSender = uniqueName.slice(1).replace(/\./g, "_");

  // Watch for portal daemon restarts.
  await addMatchRule(
    currentBus,
    [
      "type='signal'",
      `sender='${DBUS_INTERFACE}'`,
      `interface='${DBUS_INTERFACE}'`,
      `member='NameOwnerChanged'`,
      `arg0='${PORTAL_DESTINATION}'`,
    ].join(","),
  ).catch((err: Error) =>
    waylandLog("NameOwnerChanged match failed (continuing):", err.message),
  );

  // Capability probe: version >= 2 is required for preferred_trigger.
  const versionResult = await callPortal(
    currentBus,
    "Get",
    PORTAL_PATH,
    DBUS_INTERFACE + ".Properties",
    "ss",
    [GLOBAL_SHORTCUTS_INTERFACE, "version"],
  ).catch((err: Error) => {
    throw new Error(
      `GlobalShortcuts portal unavailable: ${err?.message || err}`,
    );
  });
  const version = extractNumberProperty(versionResult);
  if (version !== undefined && version < 2) {
    waylandLog(
      `GlobalShortcuts portal version ${version} < 2: preferred_trigger is ` +
        "unsupported, the user must pick keys in the portal dialog.",
    );
  } else {
    waylandLog("GlobalShortcuts portal available, version:", version);
  }
}

async function createPortalSession(): Promise<string> {
  const currentBus = runtimeBus;
  if (!currentBus) throw new Error("No D-Bus connection");

  const requestToken = token("stoat_session_req");
  const sessionToken = token("stoat_session");
  const requestPath = `/org/freedesktop/portal/desktop/request/${busSender}/${requestToken}`;

  const responsePromise = waitForRequestResponse(
    currentBus,
    requestPath,
    SESSION_RESPONSE_TIMEOUT_MS,
  );
  // If the call below fails the response never arrives; swallow the later
  // timeout rejection so it cannot crash the process.
  responsePromise.catch(() => undefined);

  const returnedPath = await callPortal(
    currentBus,
    "CreateSession",
    PORTAL_PATH,
    GLOBAL_SHORTCUTS_INTERFACE,
    "a{sv}",
    [
      [
        ["handle_token", ["s", requestToken]],
        ["session_handle_token", ["s", sessionToken]],
      ],
    ],
  ).catch((err: Error) => {
    throw new Error(`CreateSession call failed: ${err?.message || err}`);
  });

  if (typeof returnedPath === "string" && returnedPath !== requestPath) {
    waylandLog(
      "Unexpected CreateSession request path:",
      returnedPath,
      "(expected",
      requestPath,
      ")",
    );
  }

  const [response, results] = await responsePromise;
  if (response !== 0) {
    throw new Error(`CreateSession rejected by portal: ${response}`);
  }

  const handle = extractStringProperty(results, "session_handle");
  if (!handle) {
    throw new Error(
      `CreateSession returned no session_handle: ${JSON.stringify(results)}`,
    );
  }

  waylandLog("Portal session created:", handle);
  return handle;
}

async function bindPortalShortcuts(
  shortcuts: PortalShortcut[],
): Promise<boolean> {
  const currentBus = runtimeBus;
  if (!currentBus || !sessionHandle) throw new Error("No portal session");

  const requestToken = token("stoat_shortcut_req");
  const requestPath = `/org/freedesktop/portal/desktop/request/${busSender}/${requestToken}`;

  const responsePromise = waitForRequestResponse(
    currentBus,
    requestPath,
    BIND_RESPONSE_TIMEOUT_MS,
  );
  // Guard against an orphaned timeout rejection if the call itself fails.
  responsePromise.catch(() => undefined);

  const shortcutEntries = shortcuts.map((shortcut) => {
    const props: unknown[] = [["description", ["s", shortcut.description]]];
    if (shortcut.preferredTrigger) {
      props.push(["preferred_trigger", ["s", shortcut.preferredTrigger]]);
    }
    return [shortcut.shortcutId, props];
  });

  // Dev-only: show exactly what we ask the portal to grab.
  waylandLog(
    "Sending shortcuts:",
    JSON.stringify(shortcuts.map((s) => [s.shortcutId, s.preferredTrigger])),
  );

  // GNOME's GlobalShortcuts implementation takes
  // (o session, a(sa{sv}) shortcuts, s app_id, a{sv} options).
  await callPortal(
    currentBus,
    "BindShortcuts",
    PORTAL_PATH,
    GLOBAL_SHORTCUTS_INTERFACE,
    "oa(sa{sv})sa{sv}",
    [
      sessionHandle,
      shortcutEntries,
      DESKTOP_APP_ID,
      [
        ["handle_token", ["s", requestToken]],
        ["persistent", ["b", true]],
      ],
    ],
  ).catch((err: Error) => {
    throw new Error(`BindShortcuts call failed: ${err?.message || err}`);
  });

  waylandLog("BindShortcuts sent, waiting for user authorization...");
  const [response, responseOptions] = await responsePromise;

  if (response !== 0) {
    waylandLog(
      `✗ BindShortcuts rejected (code ${response}, likely cancelled by the user)`,
    );
    return false;
  }

  waylandLog("✓ Global shortcuts authorized and bound");
  // Dev-only: GNOME returns a "Bound" dict here showing which shortcuts it
  // actually grabbed, and with which trigger.
  waylandLog(
    "BindShortcuts options:",
    JSON.stringify(responseOptions ?? null).slice(0, 600),
  );

  // GNOME emits Activated/Deactivated from the portal object path, not the
  // session path. Match broadly; the router validates the session in body[0].
  await addMatchRule(
    currentBus,
    [
      "type='signal'",
      `sender='${PORTAL_DESTINATION}'`,
      `interface='${GLOBAL_SHORTCUTS_INTERFACE}'`,
    ].join(","),
  ).catch((err: Error) =>
    waylandLog("Session signal AddMatch failed:", err.message),
  );

  return true;
}

async function closePortalSession(): Promise<void> {
  const currentBus = runtimeBus;
  const handle = sessionHandle;
  sessionHandle = null;
  boundSignature = null;

  if (!currentBus || !handle) return;

  await callPortal(
    currentBus,
    "Close",
    handle,
    SESSION_INTERFACE,
    undefined,
    [],
  )
    .then(() => waylandLog("Portal session closed:", handle))
    .catch((err: Error) =>
      waylandLog("Portal session Close failed:", err?.message || err),
    );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Ensure the portal session exists and the given shortcuts are bound.
 * No-op when the shortcut set is unchanged. Replaces bindings (new session,
 * new authorization dialog) when the set changed.
 * Never throws: returns false when binding is unavailable or rejected.
 */
export async function syncPortalShortcuts(
  shortcuts: PortalShortcut[],
  newHandlers: PortalShortcutHandlers,
): Promise<boolean> {
  handlers = newHandlers;
  lastShortcuts = shortcuts;
  isPortalIntentionallyStopped = false;

  if (shortcuts.length === 0) {
    return false;
  }

  const signature = shortcutsSignature(shortcuts);
  if (boundSignature === signature && sessionHandle) {
    return true;
  }

  if (bindInFlight) {
    // Serialize concurrent syncs.
    try {
      await bindInFlight;
    } catch {
      /* fall through and retry */
    }
    if (
      boundSignature ===
        shortcutsSignature(lastShortcuts as PortalShortcut[]) &&
      sessionHandle
    ) {
      return true;
    }
  }

  const myGeneration = ++generation;

  bindInFlight = (async (): Promise<boolean> => {
    try {
      await connectAndRegister();
      if (myGeneration !== generation) return false;

      await closePortalSession();

      const handle = await createPortalSession();
      // A close()/rebind may have happened while the session request was in
      // flight; do not resurrect state on a torn-down or superseded bus.
      if (myGeneration !== generation) return false;
      sessionHandle = handle;

      const bound = await bindPortalShortcuts(shortcuts);
      if (myGeneration !== generation) return false;

      if (bound) {
        boundSignature = signature;
        portalRestartAttempts = 0;
      }
      return bound;
    } catch (err: any) {
      waylandLog("✗ Portal shortcut sync failed:", err?.message || err);
      schedulePortalReconnect("sync-failed");
      return false;
    } finally {
      bindInFlight = null;
    }
  })();

  return bindInFlight;
}

/**
 * Tear down the portal session and D-Bus connection (cleanup/disconnect path).
 */
export function closePortalShortcuts(): void {
  isPortalIntentionallyStopped = true;
  isPortalRestarting = false;

  if (portalRestartTimeout) {
    clearTimeout(portalRestartTimeout);
    portalRestartTimeout = null;
  }

  generation++;
  bindInFlight = null;
  lastShortcuts = null;
  handlers = null;
  portalRestartAttempts = 0;

  const closingBus = runtimeBus;
  const closingHandshake = busHandshakeComplete;
  const handle = sessionHandle;
  runtimeBus = null;
  busSender = "";
  busHandshakeComplete = false;
  sessionHandle = null;
  boundSignature = null;

  if (!closingBus) return;

  // Ask the portal to close the session (releasing the key grab explicitly),
  // then immediately detach and destroy the captured bus. Both steps must
  // stay on this synchronous path: a teardown deferred via .finally() used
  // to run after an immediately following registerPushToTalkHotkey() had
  // already stored its fresh connection in runtimeBus, destroying that new
  // bus mid-Hello. That showed up as repeated "Timed out waiting for D-Bus
  // Hello reply" and ~10s of dead global PTT on every settings toggle.
  // end() flushes the queued Close write, and the portal releases the
  // session/grab anyway once the bus name vanishes, so a Close that fails
  // mid-teardown is expected and irrelevant.
  if (handle) {
    callPortal(
      closingBus,
      "Close",
      handle,
      SESSION_INTERFACE,
      undefined,
      [],
    ).catch(() => undefined);
  }
  destroyBus(closingBus, closingHandshake);
}

export function isPortalSessionActive(): boolean {
  return Boolean(sessionHandle && boundSignature);
}
