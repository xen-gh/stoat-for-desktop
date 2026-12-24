export const sinkName = "stoat-virtual-sink";
export const sourceName = "stoat-virtual-source";

export const isWayland =
  process.platform === "linux" &&
  (process.env.XDG_SESSION_TYPE === "wayland" || !!process.env.WAYLAND_DISPLAY);

/**
 * Normalized desktop environment name ("kde", "gnome", "hyprland", ...), or
 * "" when the session doesn't advertise one. The Wayland portal backend is the
 * same everywhere, but xdg-desktop-portal-kde behaves differently enough (its
 * own approval dialog, per-app global-shortcut registry, one-shot activation
 * races) that behavior must be data-driven off this value rather than assumed.
 */
export const desktopEnvironment = (
  process.env.XDG_CURRENT_DESKTOP?.split(":")[0] ||
  process.env.XDG_SESSION_DESKTOP ||
  ""
).toLowerCase();

export const isKde = desktopEnvironment === "kde";
