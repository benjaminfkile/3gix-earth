// The navigation mode and each mode's speed (design section 4), remembered
// in local storage.

export type NavMode = "earth" | "fly";

export const MODE_KEY = "gx-earth.mode";

export function loadMode(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): NavMode {
  try {
    return storage?.getItem(MODE_KEY) === "fly" ? "fly" : "earth";
  } catch {
    return "earth";
  }
}

/** The speed each mode starts with, meters per second. */
export const DEFAULT_SPEED: Record<NavMode, number> = { earth: 5, fly: 500 };

const speedKey = (mode: NavMode) => `gx-earth.speed.${mode}`;

/** The speed last set in a mode, its default when none (or not a positive number) is stored. */
export function loadSpeed(mode: NavMode, storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): number {
  try {
    const v = Number(storage?.getItem(speedKey(mode)));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_SPEED[mode];
  } catch {
    return DEFAULT_SPEED[mode];
  }
}

export function saveSpeed(mode: NavMode, speed: number, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(speedKey(mode), String(speed));
  } catch {
    // Storage refused: the speed just is not remembered.
  }
}

export function saveMode(mode: NavMode, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(MODE_KEY, mode);
  } catch {
    // Storage refused (private mode, quota): the mode just is not remembered.
  }
}
