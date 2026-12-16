import { describe, expect, it, vi } from "vitest";
import type { Pose } from "3gix-renderer";
import { enu, headingTilt, orientationFrom, rotate, type Quat } from "../geo/enu";
import { fromPosition, rad, toPosition } from "../geo/wgs84";
import { DRAG_LOOK, FlyController, KEY_LOOK, MAX_LOOK_TILT, MAX_SPEED, MIN_SPEED, WHEEL_SPEED, arrowLook, attachFly, flightInput, stickVector, type FlyOptions, type FlyRenderer } from "./fly";
import { CLEARANCE } from "./math";

const ELEVATION = 1000;

/** The horizon's roll: the camera's right axis against the local vertical, radians. */
function roll(p: Pose): number {
  const g = fromPosition(p.position);
  const right = rotate(p.orientation as Quat, [1, 0, 0]);
  const up = enu(g.lat, g.lon).up;
  return Math.asin(right[0] * up[0] + right[1] * up[1] + right[2] * up[2]);
}

function setup(height = 500, tilt = rad(10), options: FlyOptions = { speed: 120 }) {
  const position = toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + height });
  let pose: Pose = { frameId: 4, position, orientation: orientationFrom(position, 0, tilt), speed: 1 };
  const frames: Array<() => void> = [];
  const r = {
    setCamera: vi.fn((p: Pose, _o?: unknown) => {
      pose = p;
    }),
    getCamera: vi.fn(() => pose),
    surfaceHeight: vi.fn((): { height: number; level: number; finer: boolean } | null => ({ height: ELEVATION, level: 10, finer: false })),
    setFlightInput: vi.fn(),
    setSpeed: vi.fn(),
  };
  const fly = new FlyController(r as unknown as FlyRenderer, options, (fn) => {
    frames.push(fn);
    return () => frames.splice(frames.indexOf(fn), 1);
  });
  /** Runs `n` animation frames. */
  const run = (n: number) => {
    for (let i = 0; i < n; i++) frames.shift()?.();
  };
  return { fly, r, pose: () => pose, run, frames };
}

describe("flightInput", () => {
  it("maps the keys to camera axes: W forward (-z), A/D sideways, E/Space up, Q/C down", () => {
    expect(flightInput(new Set())).toEqual({ move: [0, 0, 0], look: [0, 0, 0], boost: false });
    expect(flightInput(new Set(["KeyW"])).move).toEqual([0, 0, -1]);
    expect(flightInput(new Set(["KeyS"])).move).toEqual([0, 0, 1]);
    expect(flightInput(new Set(["KeyD", "KeyE"])).move).toEqual([1, 1, 0]);
    expect(flightInput(new Set(["KeyA", "KeyC"])).move).toEqual([-1, -1, 0]);
    expect(flightInput(new Set(["Space", "KeyE"])).move).toEqual([0, 1, 0]);
    expect(flightInput(new Set(["KeyW", "KeyS", "KeyQ", "Space"])).move).toEqual([0, 0, 0]);
  });

  it("never sends look (arrow keys turn through setCamera) and boosts with either Shift", () => {
    expect(flightInput(new Set(["ArrowLeft", "ArrowUp"])).look).toEqual([0, 0, 0]);
    expect(arrowLook(new Set(["ArrowLeft", "ArrowUp"]))).toEqual({ heading: -KEY_LOOK, tilt: -KEY_LOOK });
    expect(arrowLook(new Set(["ArrowRight", "ArrowDown"]))).toEqual({ heading: KEY_LOOK, tilt: KEY_LOOK });
    expect(flightInput(new Set(["ShiftLeft"])).boost).toBe(true);
    expect(flightInput(new Set(["ShiftRight"])).boost).toBe(true);
    expect(flightInput(new Set(), undefined, true).boost).toBe(true);
  });

  it("maps the joystick: up flies forward, right moves right, kept inside the unit circle", () => {
    expect(flightInput(new Set(), { x: 0, y: -1 }).move).toEqual([0, 0, -1]);
    expect(flightInput(new Set(), { x: 0.5, y: 0 }).move).toEqual([0.5, 0, 0]);
    const s = stickVector({ x: 3, y: 4 });
    expect(s.x).toBeCloseTo(0.6);
    expect(s.y).toBeCloseTo(0.8);
    expect(stickVector({ x: 0.3, y: -0.4 })).toEqual({ x: 0.3, y: -0.4 });
    expect(stickVector({ x: NaN, y: 0 })).toEqual({ x: 0, y: 0 });
    // Keys and stick together never pass 1.
    expect(flightInput(new Set(["KeyW"]), { x: 0, y: -1 }).move).toEqual([0, 0, -1]);
  });
});

describe("FlyController", () => {
  it("flies at the speed it was given, whatever the height", () => {
    const { fly, r, pose } = setup(500);
    expect(r.setSpeed).toHaveBeenCalledTimes(1);
    expect(r.setSpeed).toHaveBeenLastCalledWith(120);
    for (const h of [3, 200_000]) {
      fly.onCamera({ ...pose(), position: toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + h }) });
    }
    expect(r.setSpeed).toHaveBeenCalledTimes(1);
    expect(r.setCamera).not.toHaveBeenCalled();
  });

  it("sets the speed from the slider and the wheel, inside the limits", () => {
    const onSpeed = vi.fn();
    const { fly, r } = setup(500, rad(10), { speed: 100, onSpeed });
    fly.wheel(-1);
    expect(fly.getSpeed()).toBeCloseTo(100 * WHEEL_SPEED, 9);
    expect(r.setSpeed).toHaveBeenLastCalledWith(fly.getSpeed());
    expect(onSpeed).toHaveBeenLastCalledWith(fly.getSpeed());
    fly.wheel(2);
    expect(fly.getSpeed()).toBeCloseTo(100 / WHEEL_SPEED, 9);
    // The slider does not report back to itself.
    onSpeed.mockClear();
    fly.setSpeed(1e12);
    expect(fly.getSpeed()).toBe(MAX_SPEED);
    fly.setSpeed(0);
    expect(fly.getSpeed()).toBe(MIN_SPEED);
    expect(onSpeed).not.toHaveBeenCalled();
    fly.wheel(2);
    expect(fly.getSpeed()).toBe(MIN_SPEED);
    expect(onSpeed).not.toHaveBeenCalled();
  });

  it("stops a flight at 6 feet above the ground, and no higher", () => {
    const { fly, r, pose } = setup();
    const low = toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + 0.5 });
    fly.onCamera({ ...pose(), position: low });
    expect(r.setCamera).toHaveBeenCalledTimes(1);
    expect(r.setCamera.mock.calls[0][1]).toEqual({ ride: true });
    expect(CLEARANCE).toBeCloseTo(6 * 0.3048, 9);
    expect(fromPosition(pose().position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
    r.setCamera.mockClear();
    fly.onCamera(pose());
    expect(r.setCamera).not.toHaveBeenCalled();
  });

  it("a look right after the ground moved the camera keeps the ground's position", () => {
    // The pose read is a tick old: it still has the position from before the lift.
    const position = toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + 0.5 });
    const ticked: Pose = { frameId: 4, position, orientation: orientationFrom(position, 0, rad(10)), speed: 120 };
    const written: Pose[] = [];
    const r = {
      setCamera: vi.fn((p: Pose) => void written.push(p)),
      getCamera: vi.fn(() => ticked),
      surfaceHeight: vi.fn(() => ({ height: ELEVATION, level: 10, finer: false })),
      setFlightInput: vi.fn(),
      setSpeed: vi.fn(),
    };
    const fly = new FlyController(r as unknown as FlyRenderer, { speed: 120 });
    fly.look(10, 0);
    expect(written).toHaveLength(2);
    expect(fromPosition(written[1].position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
    expect(headingTilt(written[1].position, written[1].orientation as Quat).heading).toBeCloseTo(10 * DRAG_LOOK, 6);
  });

  it("walking holds the camera at 6 feet above the ground, from above and from below", () => {
    const { fly, r, pose } = setup(500, rad(10), { speed: 5, walk: true });
    expect(fromPosition(pose().position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
    expect(r.setCamera).toHaveBeenLastCalledWith(expect.objectContaining({ speed: 5 }), { ride: true });
    for (const h of [0.2, 40]) {
      fly.onCamera({ ...pose(), position: toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + h }) });
      expect(fromPosition(pose().position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
    }
    r.setCamera.mockClear();
    fly.onCamera(pose());
    expect(r.setCamera).not.toHaveBeenCalled();
  });

  it("while moving, sets the height for the ground the next tick reaches, so the picture is never a tick of slope behind", () => {
    // The ground rises 1 m for every meter east; each tick moves 2 m east.
    const lat = rad(46.87);
    const lon0 = rad(-113.99);
    const mPerRad = 6_378_137 * Math.cos(lat);
    const groundAt = (lon: number) => ELEVATION + (lon - lon0) * mPerRad;
    for (const walk of [true, false]) {
      let pose: Pose = { frameId: 4, position: [0, 0, 0], orientation: [0, 0, 0, 1], speed: 5 };
      const place = (east: number, height: number) => {
        const position = toPosition({ lat, lon: lon0 + east / mPerRad, height });
        pose = { ...pose, position, orientation: orientationFrom(position, rad(90), 0) };
      };
      place(0, ELEVATION + CLEARANCE);
      const r = {
        setCamera: vi.fn((p: Pose) => {
          pose = p;
        }),
        getCamera: vi.fn(() => pose),
        surfaceHeight: vi.fn((_f: number, d: number[]) => ({ height: groundAt(Math.atan2(d[1], d[0])), level: 10, finer: false })),
        setFlightInput: vi.fn(),
        setSpeed: vi.fn(),
      };
      const fly = new FlyController(r as unknown as FlyRenderer, { speed: 120, walk });
      fly.keyDown("KeyW");
      let east = 0;
      const drawn: number[] = [];
      for (let tick = 0; tick < 6; tick++) {
        // The tick: the camera moves 2 m east at the height it was left at, is drawn, and the event comes.
        east += 2;
        place(east, fromPosition(pose.position).height);
        drawn.push(fromPosition(pose.position).height - groundAt(lon0 + east / mPerRad));
        fly.onCamera(pose);
      }
      // The first move is not known ahead; from the third tick on the camera is drawn at the clearance.
      for (const above of drawn.slice(2)) expect(above).toBeCloseTo(CLEARANCE, 2);
      // Letting go: no step is expected, so the height is the one for the ground here.
      fly.keyUp("KeyW");
      fly.onCamera(pose);
      const above = fromPosition(pose.position).height - groundAt(lon0 + east / mPerRad);
      // Walking comes back to the clearance; a flight is only ever lifted, never brought down.
      if (walk) expect(above).toBeCloseTo(CLEARANCE, 2);
      else expect(above).toBeGreaterThanOrEqual(CLEARANCE - 1e-6);
    }
  });

  it("comes down when the ground loads under a still camera", () => {
    const { r, pose } = setup(500, rad(10), { speed: 5 });
    r.surfaceHeight.mockReturnValue(null);
    const walk = new FlyController(r as unknown as FlyRenderer, { speed: 5, walk: true });
    expect(r.setCamera).not.toHaveBeenCalled();
    r.surfaceHeight.mockReturnValue({ height: ELEVATION, level: 10, finer: false });
    walk.refresh();
    expect(fromPosition(pose().position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
  });

  it("walking waits for the ground to load before coming down, and leaves a flight to a place alone", () => {
    const { fly, r, pose } = setup(500, rad(10), { speed: 5 });
    r.surfaceHeight.mockReturnValue(null);
    const walk = new FlyController(r as unknown as FlyRenderer, { speed: 5, walk: true });
    expect(r.setCamera).not.toHaveBeenCalled();
    r.surfaceHeight.mockReturnValue({ height: ELEVATION, level: 10, finer: false });
    walk.hold(true);
    walk.onCamera(pose());
    expect(r.setCamera).not.toHaveBeenCalled();
    walk.hold(false);
    expect(fromPosition(pose().position).height).toBeCloseTo(ELEVATION + CLEARANCE, 6);
    fly.dispose();
  });

  it("walking moves level along the heading whatever the tilt, and has no up and down keys", () => {
    const { fly, r } = setup(500, rad(30), { speed: 5, walk: true });
    expect(fly.keyDown("KeyE")).toBe(true);
    expect(r.setFlightInput).not.toHaveBeenCalled();
    fly.keyDown("KeyW");
    let sent = r.setFlightInput.mock.calls.at(-1)?.[0] as { move: number[] };
    expect(sent.move[0]).toBe(0);
    expect(sent.move[1]).toBeCloseTo(Math.sin(rad(30)), 9);
    expect(sent.move[2]).toBeCloseTo(-Math.cos(rad(30)), 9);
    // Looking down further: the input follows the tilt.
    fly.look(0, rad(20) / DRAG_LOOK);
    sent = r.setFlightInput.mock.calls.at(-1)?.[0] as { move: number[] };
    expect(sent.move[1]).toBeCloseTo(Math.sin(rad(50)), 6);
    expect(sent.move[2]).toBeCloseTo(-Math.cos(rad(50)), 6);
    expect(flightInput(new Set(["KeyD", "KeyE", "Space"]), undefined, false, rad(30)).move).toEqual([1, 0, 0]);
  });

  it("holds the flight input for keys and clears it when everything is let go", () => {
    const { fly, r } = setup();
    expect(fly.keyDown("KeyW")).toBe(true);
    expect(r.setFlightInput).toHaveBeenLastCalledWith({ move: [0, 0, -1], look: [0, 0, 0], boost: false });
    expect(fly.keyDown("KeyW")).toBe(true);
    expect(r.setFlightInput).toHaveBeenCalledTimes(1);
    expect(fly.keyDown("KeyZ")).toBe(false);
    fly.keyUp("KeyW");
    expect(r.setFlightInput).toHaveBeenLastCalledWith(null);
    fly.setStick({ x: 0, y: -0.5 });
    fly.setBoost(true);
    expect(r.setFlightInput).toHaveBeenLastCalledWith({ move: [0, 0, -0.5], look: [0, 0, 0], boost: true });
    fly.clear();
    expect(r.setFlightInput).toHaveBeenLastCalledWith(null);
  });

  it("looks by turning in place", () => {
    const { fly, pose } = setup();
    const before = pose();
    fly.look(100, 50);
    const after = pose();
    expect(after.position).toEqual(before.position);
    const a = headingTilt(after.position, after.orientation as Quat);
    expect(a.heading).toBeCloseTo(100 * DRAG_LOOK, 6);
    expect(a.tilt).toBeCloseTo(rad(10) + 50 * DRAG_LOOK, 6);
  });

  it("adds up the looks that come between two ticks", () => {
    // The renderer's pose is a tick old and a set camera applies at the next tick.
    const position = toPosition({ lat: rad(46.87), lon: rad(-113.99), height: ELEVATION + 500 });
    let ticked: Pose = { frameId: 4, position, orientation: orientationFrom(position, 0, rad(10)), speed: 500 };
    let pending: Pose | null = null;
    const r = {
      setCamera: vi.fn((p: Pose) => {
        pending = p;
      }),
      getCamera: vi.fn(() => ticked),
      surfaceHeight: vi.fn(() => ({ height: ELEVATION, level: 10, finer: false })),
      setFlightInput: vi.fn(),
      setSpeed: vi.fn(),
    };
    const tick = () => {
      if (pending) ticked = pending;
      pending = null;
    };
    const fly = new FlyController(r as unknown as FlyRenderer, { speed: 500 });
    fly.look(40, 0);
    fly.look(30, 10);
    fly.look(30, 10);
    tick();
    let a = headingTilt(ticked.position, ticked.orientation as Quat);
    expect(a.heading).toBeCloseTo(100 * DRAG_LOOK, 6);
    expect(a.tilt).toBeCloseTo(rad(10) + 20 * DRAG_LOOK, 6);
    // And on from the ticked pose.
    fly.look(-50, 0);
    tick();
    a = headingTilt(ticked.position, ticked.orientation as Quat);
    expect(a.heading).toBeCloseTo(50 * DRAG_LOOK, 6);
    // Something else turned the camera: the state is taken from the pose again.
    ticked = { ...ticked, orientation: orientationFrom(position, rad(90), rad(20)) };
    fly.look(10, 0);
    tick();
    a = headingTilt(ticked.position, ticked.orientation as Quat);
    expect(a.heading).toBeCloseTo(rad(90) + 10 * DRAG_LOOK, 6);
    expect(a.tilt).toBeCloseTo(rad(20), 6);
  });

  it("writes a look with the speed last set, not the pose's older one", () => {
    const { fly, r, pose } = setup(500);
    // The pose still has the speed from before it was set.
    expect(pose().speed).toBe(1);
    fly.setSpeed(300);
    fly.look(10, 0);
    expect(r.setCamera).toHaveBeenLastCalledWith(expect.objectContaining({ speed: 300 }), { ride: true });
  });

  it("turns with the arrow keys each frame until let go, without a flight input", () => {
    const { fly, r, pose, run, frames } = setup();
    fly.keyDown("ArrowLeft");
    expect(r.setFlightInput).not.toHaveBeenCalled();
    run(10);
    expect(headingTilt(pose().position, pose().orientation as Quat).heading).toBeCloseTo(2 * Math.PI - 10 * KEY_LOOK, 6);
    fly.keyUp("ArrowLeft");
    run(1);
    expect(frames).toHaveLength(0);
  });

  it("keeps the heading through a left turn then a pitch, tilted down", () => {
    const { fly, pose, run } = setup(500, rad(45));
    fly.keyDown("ArrowLeft");
    run(Math.round(rad(90) / KEY_LOOK));
    fly.keyUp("ArrowLeft");
    run(1);
    const turnedLeft = headingTilt(pose().position, pose().orientation as Quat).heading;
    expect(Math.abs(roll(pose()))).toBeLessThan(1e-9);
    fly.keyDown("ArrowUp");
    run(20);
    fly.keyUp("ArrowUp");
    run(1);
    const a = headingTilt(pose().position, pose().orientation as Quat);
    expect(a.heading).toBeCloseTo(turnedLeft, 9);
    expect(a.tilt).toBeCloseTo(rad(45) - 20 * KEY_LOOK, 9);
    fly.look(0, 300);
    expect(headingTilt(pose().position, pose().orientation as Quat).heading).toBeCloseTo(turnedLeft, 9);
  });

  it("never rolls the horizon and clamps tilt at 89 degrees", () => {
    const { fly, pose } = setup(500, rad(30));
    const moves: Array<[number, number]> = [[-500, 0], [0, 400], [800, -900], [-300, 2000], [1234, -77], [0, -5000]];
    for (const [dx, dy] of moves) {
      fly.look(dx, dy);
      expect(Math.abs(roll(pose()))).toBeLessThan(1e-9);
      expect(Math.abs(headingTilt(pose().position, pose().orientation as Quat).tilt)).toBeLessThanOrEqual(MAX_LOOK_TILT + 1e-9);
    }
    expect(headingTilt(pose().position, pose().orientation as Quat).tilt).toBeCloseTo(-MAX_LOOK_TILT, 9);
  });
});

describe("attachFly", () => {
  function mount() {
    const el = document.createElement("div");
    const input = document.createElement("input");
    el.appendChild(input);
    document.body.appendChild(el);
    const f = { keyDown: vi.fn((c: string) => c === "KeyW"), keyUp: vi.fn(() => true), look: vi.fn(), wheel: vi.fn(), clear: vi.fn() };
    const detach = attachFly(el, f);
    return { el, input, f, detach };
  }

  it("takes keys only while the view itself has focus, and keeps them from the page", () => {
    const { el, input, f, detach } = mount();
    const page = vi.fn();
    document.addEventListener("keydown", page);
    input.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", bubbles: true }));
    expect(f.keyDown).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
    const e = new KeyboardEvent("keydown", { code: "KeyW", bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    expect(f.keyDown).toHaveBeenCalledWith("KeyW");
    expect(e.defaultPrevented).toBe(true);
    expect(page).toHaveBeenCalledTimes(1);
    el.dispatchEvent(new FocusEvent("blur"));
    expect(f.clear).toHaveBeenCalled();
    document.removeEventListener("keydown", page);
    detach();
    el.remove();
  });

  it("changes the speed with the wheel over the view, kept from the page", () => {
    const { el, input, f, detach } = mount();
    const e = new WheelEvent("wheel", { deltaY: -100, deltaMode: 0, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    expect(f.wheel).toHaveBeenCalledWith(-1);
    expect(e.defaultPrevented).toBe(true);
    input.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }));
    expect(f.wheel).toHaveBeenCalledTimes(1);
    detach();
    el.remove();
  });

  it("looks by dragging on the view", () => {
    const { el, f, detach } = mount();
    const fire = (type: string, target: EventTarget, x: number, y: number) => {
      const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
      Object.assign(e, { pointerId: 1, pointerType: "touch" });
      target.dispatchEvent(e);
    };
    fire("pointerdown", el, 10, 10);
    fire("pointermove", window, 30, 15);
    expect(f.look).toHaveBeenCalledWith(20, 5);
    fire("pointerup", window, 30, 15);
    fire("pointermove", window, 50, 15);
    expect(f.look).toHaveBeenCalledTimes(1);
    detach();
    el.remove();
  });
});
