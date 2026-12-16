// Both navigation modes (design section 4), through `setFlightInput`,
// `setSpeed`, and `setSurfaceClearance`: Fly mode is free flight that stops
// at the ground clearance; Earth mode walks, the camera held at the
// clearance above the ground and moving level whatever the tilt. The
// renderer keeps the clearance in the tick that moves the camera, so no
// picture shows the camera lower, whatever the speed. The speed is the one the person set (the
// wheel or the slider), not taken from the height. Keys, the touch
// joystick, and the boost button are turned into one held flight input for
// moving (`move` and `boost`, never `look`).
// Looking (arrow keys, mouse, finger) is applied here instead: heading and
// tilt are kept as state, heading turns about the local vertical and tilt
// about the camera's right axis, and the orientation is written with
// `setCamera` built from the two, so the horizon never rolls. The renderer's
// `look` turns about the camera's own axes, which rolls the horizon after a
// turn while tilted. The pure parts (keys and joystick to flight input) come
// first; the controller and the DOM listeners after.

import type { FlightInput, Pose, Renderer, Vec3 } from "3gix-renderer";
import { EARTH_FRAME, RIDE } from "../earth";
import { headingTilt, type Quat } from "../geo/enu";
import { rad } from "../geo/wgs84";
import { turned } from "../view";
import { CLEARANCE, wheelNotches } from "./math";

/** Arrow keys turn this much each animation frame (about 1.2 radians a second at 60 frames a second). */
export const KEY_LOOK = 0.02;
/** Mouse or finger look, radians per pixel. */
export const DRAG_LOOK = 0.003;
/** Looking up or down stops short of straight up or down. */
export const MAX_LOOK_TILT = rad(89);

/** The speed a person can set, meters per second. */
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 1_000_000;
/** One wheel notch multiplies the speed by this (up faster, down slower). */
export const WHEEL_SPEED = 1.25;
export const clampSpeed = (v: number): number => (Number.isFinite(v) ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, v)) : MIN_SPEED);

/** The keys Fly mode reads (`KeyboardEvent.code`). */
export const FLY_KEYS = new Set([
  "KeyW",
  "KeyS",
  "KeyA",
  "KeyD",
  "KeyE",
  "KeyQ",
  "Space",
  "KeyC",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ShiftLeft",
  "ShiftRight",
]);

/** A joystick deflection: x right and y down, each in -1 to 1. */
export interface Stick {
  x: number;
  y: number;
}

const ZERO: Stick = { x: 0, y: 0 };

/**
 * The flight input for held keys (codes), a joystick deflection, and the
 * boost button. Camera axes: +x right, +y up, -z forward (the camera looks
 * along its -z). `look` is always zero: looking is applied with `setCamera`
 * (see `arrowLook`).
 *
 * With `walkTilt` (the camera's tilt, radians below level) the input walks:
 * the up and down keys do nothing, and forward and back move level along
 * the heading instead of along the view, so looking down does not slow the
 * walk or push into the ground.
 */
export function flightInput(keys: ReadonlySet<string>, stick: Stick = ZERO, boostButton = false, walkTilt?: number): FlightInput {
  const k = (code: string) => (keys.has(code) ? 1 : 0);
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  const s = stickVector(stick);
  const boost = boostButton || keys.has("ShiftLeft") || keys.has("ShiftRight");
  const x = clamp(k("KeyD") - k("KeyA") + s.x);
  const z = clamp(k("KeyS") - k("KeyW") + s.y);
  if (walkTilt !== undefined) {
    // The level direction ahead, in camera axes: (0, sin tilt, -cos tilt).
    const move: Vec3 = z === 0 ? [x, 0, 0] : [x, -z * Math.sin(walkTilt), z * Math.cos(walkTilt)];
    return { move, look: [0, 0, 0], boost };
  }
  const move: Vec3 = [x, clamp(Math.min(1, k("KeyE") + k("Space")) - Math.min(1, k("KeyQ") + k("KeyC"))), z];
  return { move, look: [0, 0, 0], boost };
}

/** The turn the held arrow keys make in one frame: heading (radians, positive right) and tilt (radians, positive down). */
export function arrowLook(keys: ReadonlySet<string>): { heading: number; tilt: number } {
  const k = (code: string) => (keys.has(code) ? 1 : 0);
  return { heading: (k("ArrowRight") - k("ArrowLeft")) * KEY_LOOK, tilt: (k("ArrowDown") - k("ArrowUp")) * KEY_LOOK };
}

/** A joystick deflection kept inside the unit circle. Pushing up (y negative) flies forward. */
export function stickVector({ x, y }: Stick): Stick {
  const n = Math.hypot(x, y);
  if (!Number.isFinite(n) || n === 0) return ZERO;
  return n > 1 ? { x: x / n, y: y / n } : { x, y };
}

/** Whether a flight input holds nothing. */
export function idle(f: FlightInput): boolean {
  return !f.boost && f.move.every((v) => v === 0) && f.look.every((v) => v === 0);
}

/** What Fly mode needs from the renderer. */
export type FlyRenderer = Pick<Renderer, "setCamera" | "getCamera" | "setFlightInput" | "setSpeed" | "setSurfaceClearance">;

/** Runs `fn` before the next frame; returns a cancel. */
export type FrameScheduler = (fn: () => void) => () => void;

const animationFrame: FrameScheduler = (fn) => {
  if (typeof requestAnimationFrame !== "function") {
    const t = setTimeout(fn, 16);
    return () => clearTimeout(t);
  }
  const id = requestAnimationFrame(fn);
  return () => cancelAnimationFrame(id);
};

const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

export interface FlyOptions {
  /** Walk (Earth mode): held at the clearance above the ground. Default false (Fly mode). */
  walk?: boolean;
  /** The speed to start with, meters per second. */
  speed: number;
  /** The wheel changed the speed. */
  onSpeed?: (speed: number) => void;
}

export class FlyController {
  private keys = new Set<string>();
  private stick: Stick = ZERO;
  private boost = false;
  private speed: number;
  private readonly walk: boolean;
  private readonly onSpeed: ((speed: number) => void) | undefined;
  private sent: FlightInput | null = null;
  /** Walking: the tilt the flight input sent was built for. */
  private sentTilt = 0;
  /** While held (a flight to a place runs) the clearance is off. */
  private held = false;
  /**
   * The look state, the orientation last written from it, and the
   * orientation the camera had when it was written (both null until the
   * first look).
   */
  private heading = 0;
  private tilt = 0;
  private written: Quat | null = null;
  private writtenOver: Quat | null = null;
  private cancelFrame: (() => void) | null = null;

  constructor(
    private readonly r: FlyRenderer,
    options: FlyOptions,
    private readonly frame: FrameScheduler = animationFrame,
  ) {
    this.walk = options.walk ?? false;
    this.onSpeed = options.onSpeed;
    this.speed = clampSpeed(options.speed);
    r.setSpeed(this.speed);
    this.applyClearance();
  }

  /** Flying stops at the clearance; walking is held at it. Off while a flight to a place owns the camera. */
  private applyClearance(): void {
    // Ice is ground (a solid sheet's top); water is not: the camera goes through it to the bottom.
    this.r.setSurfaceClearance(this.held ? null : CLEARANCE, { hold: this.walk, solidSheets: true });
  }

  /** The `camera` event: walking, the held input follows the tilt (something else may have turned the camera). */
  onCamera(pose: Pose): void {
    if (pose.frameId !== EARTH_FRAME || !this.walk || this.sent === null) return;
    const { tilt } = headingTilt(pose.position, pose.orientation as Quat);
    if (Math.abs(tilt - this.sentTilt) > 1e-6) this.send();
  }

  /** Lets something else fly the camera (a flight to a place): the clearance is off until it lets go. */
  hold(on: boolean): void {
    if (this.held === on) return;
    this.held = on;
    this.applyClearance();
  }

  /** The set speed, meters per second. */
  getSpeed(): number {
    return this.speed;
  }

  /** Sets the speed (the slider), kept inside the limits. */
  setSpeed(speed: number): void {
    const v = clampSpeed(speed);
    if (v === this.speed) return;
    this.speed = v;
    this.r.setSpeed(v);
  }

  /** Wheel notches, down positive: up goes faster, down slower. */
  wheel(notches: number): void {
    if (!Number.isFinite(notches) || notches === 0) return;
    const before = this.speed;
    this.setSpeed(this.speed * WHEEL_SPEED ** -notches);
    if (this.speed !== before) this.onSpeed?.(this.speed);
  }

  /** A key went down; true when Fly mode uses it. */
  keyDown(code: string): boolean {
    if (!FLY_KEYS.has(code)) return false;
    if (this.keys.has(code)) return true;
    this.keys.add(code);
    this.send();
    this.startArrows();
    return true;
  }

  keyUp(code: string): boolean {
    if (!FLY_KEYS.has(code)) return false;
    this.keys.delete(code);
    this.send();
    return true;
  }

  private startArrows(): void {
    if (this.cancelFrame || !ARROWS.some((a) => this.keys.has(a))) return;
    const step = () => {
      this.cancelFrame = null;
      const t = arrowLook(this.keys);
      if (t.heading === 0 && t.tilt === 0) return;
      this.turn(t.heading, t.tilt);
      this.cancelFrame = this.frame(step);
    };
    this.cancelFrame = this.frame(step);
  }

  setStick(stick: Stick): void {
    this.stick = stick;
    this.send();
  }

  setBoost(on: boolean): void {
    this.boost = on;
    this.send();
  }

  /** Turns the camera in place by a mouse or finger move, pixels. Right and down look right and down. */
  look(dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    this.turn(dx * DRAG_LOOK, dy * DRAG_LOOK);
  }

  /**
   * Turns the heading about the local vertical and the tilt about the
   * camera's right axis (radians; positive right and down), with no roll.
   * The state is taken again from the pose when something else turned the
   * camera since the last look (the compass, a flight).
   *
   * `getCamera` is the pose of the last tick and `setCamera` applies at the
   * next one, so several looks can come between two ticks: the pose then
   * still has the orientation the last look was written over, and the
   * looks add up. The pose's speed is also a tick old, so the speed last
   * set from the height is written with the pose, or `setCamera` would put
   * the old speed back.
   */
  turn(dHeading: number, dTilt: number): void {
    const pose = this.r.getCamera();
    if (pose.frameId !== EARTH_FRAME) return;
    const q = pose.orientation as Quat;
    const same = (a: Quat | null) => a !== null && q.every((v, i) => v === a[i]);
    if (!same(this.written) && !same(this.writtenOver)) {
      const ht = headingTilt(pose.position, q);
      this.heading = ht.heading;
      this.tilt = ht.tilt;
    }
    const full = 2 * Math.PI;
    this.heading = (((this.heading + dHeading) % full) + full) % full;
    this.tilt = Math.max(-MAX_LOOK_TILT, Math.min(MAX_LOOK_TILT, this.tilt + dTilt));
    const next = turned(pose, this.heading, this.tilt);
    this.written = next.orientation as Quat;
    this.writtenOver = q;
    this.r.setCamera({ ...next, speed: this.speed }, RIDE);
    if (this.walk && this.sent !== null) this.send(this.tilt);
  }

  /** Lets go of every key, the stick, and boost, and clears the renderer's flight input. */
  clear(): void {
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.keys.clear();
    this.stick = ZERO;
    this.boost = false;
    this.sent = null;
    this.r.setFlightInput(null);
  }

  /** Sends the held input; walking, built for `tilt` (the pose's when not given). */
  private send(tilt?: number): void {
    let walkTilt: number | undefined;
    if (this.walk) {
      const pose = this.r.getCamera();
      walkTilt = tilt ?? headingTilt(pose.position, pose.orientation as Quat).tilt;
      this.sentTilt = walkTilt;
    }
    const f = flightInput(this.keys, this.stick, this.boost, walkTilt);
    if (idle(f)) {
      if (this.sent !== null) {
        this.sent = null;
        this.r.setFlightInput(null);
      }
      return;
    }
    this.sent = f;
    this.r.setFlightInput(f);
  }

  dispose(): void {
    this.clear();
    this.r.setSurfaceClearance(null);
  }
}

/** What the DOM listeners drive. */
export interface FlyInput {
  keyDown(code: string): boolean;
  keyUp(code: string): boolean;
  look(dx: number, dy: number): void;
  /** Wheel notches (`wheelNotches`), down positive. */
  wheel(notches: number): void;
  clear(): void;
}

/**
 * The listeners of both modes on the view's container `el`. Keys count only while
 * the view itself has focus (not a box or button placed over it), and the
 * keys used are kept from the page. A mouse click takes pointer lock where
 * supported, then mouse moves look; otherwise (and for touch) dragging on
 * the view looks. The wheel over the view changes the speed. Losing focus
 * lets go of everything.
 */
export function attachFly(el: HTMLElement, f: FlyInput): () => void {
  const prevTabIndex = el.getAttribute("tabindex");
  const prevTouchAction = el.style.touchAction;
  el.tabIndex = 0;
  el.style.touchAction = "none";
  const onView = (target: EventTarget | null) => target === el || target instanceof HTMLCanvasElement;
  const locked = () => typeof document !== "undefined" && document.pointerLockElement === el;
  let drag: { id: number; x: number; y: number } | null = null;

  const keydown = (e: KeyboardEvent) => {
    if (!onView(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (f.keyDown(e.code)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const keyup = (e: KeyboardEvent) => {
    if (f.keyUp(e.code) && onView(e.target)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const blur = () => f.clear();

  const down = (e: PointerEvent) => {
    if (!onView(e.target)) return;
    el.focus({ preventScroll: true });
    if (e.pointerType === "mouse" && typeof el.requestPointerLock === "function" && !locked()) {
      try {
        const p = el.requestPointerLock() as unknown;
        if (p instanceof Promise) p.catch(() => {});
      } catch {
        // Not supported here: dragging looks instead.
      }
    }
    if (drag === null) drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const move = (e: PointerEvent) => {
    if (locked()) {
      f.look(e.movementX ?? 0, e.movementY ?? 0);
      return;
    }
    if (!drag || drag.id !== e.pointerId) return;
    f.look(e.clientX - drag.x, e.clientY - drag.y);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const up = (e: PointerEvent) => {
    if (drag && drag.id === e.pointerId) drag = null;
  };
  const menu = (e: Event) => {
    if (onView(e.target)) e.preventDefault();
  };
  const wheel = (e: WheelEvent) => {
    if (!onView(e.target)) return;
    e.preventDefault();
    f.wheel(wheelNotches(e.deltaY, e.deltaMode));
  };

  el.addEventListener("keydown", keydown);
  el.addEventListener("keyup", keyup);
  el.addEventListener("blur", blur);
  el.addEventListener("pointerdown", down);
  el.addEventListener("contextmenu", menu);
  el.addEventListener("wheel", wheel, { passive: false });
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  return () => {
    el.removeEventListener("keydown", keydown);
    el.removeEventListener("keyup", keyup);
    el.removeEventListener("blur", blur);
    el.removeEventListener("pointerdown", down);
    el.removeEventListener("contextmenu", menu);
    el.removeEventListener("wheel", wheel);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    if (locked()) document.exitPointerLock?.();
    if (prevTabIndex === null) el.removeAttribute("tabindex");
    else el.setAttribute("tabindex", prevTabIndex);
    el.style.touchAction = prevTouchAction;
  };
}
