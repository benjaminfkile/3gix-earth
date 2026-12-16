// The ground under a point (design section 4).
//
// `surfaceHeight(frame, direction)` (renderer `api.md` section 6, from
// `gx_core::surface`): the reference point is where `direction` from the
// frame origin meets the reference ellipsoid, and the drawn surface lies
// `height` meters from it along the ellipsoid's outward normal there. So for
// the geodetic latitude and longitude under a point, the direction to ask
// along is the one through the ellipsoid point at that latitude and
// longitude (`toDirection`), and the ground point is that ellipsoid point
// moved `height` along the geodetic up: on the same normal as the point.
//
// Ice is ground: where a solid sheet (an ice sheet, a glacier) lies over the
// rock, the ground is its top (`sheetTop`), as the renderer's surface
// clearance with `solidSheets` has it. Water is not: under a fluid sheet the
// ground is the bottom.

import type { LayerInfo, SheetTop, SurfaceHeight, Vec3 } from "3gix-renderer";
import { EARTH_FRAME } from "../earth";
import { fromPosition, toDirection, toPosition } from "./wgs84";

/** What `groundUnder` needs from the renderer. */
export interface SurfaceSource {
  surfaceHeight(frameId: number, direction: Vec3): SurfaceHeight | null;
  /** The build's layers and a sheet layer's top; without them only the base counts. */
  layers?(): Pick<LayerInfo, "id" | "kind">[];
  sheetTop?(frameId: number, layer: string, direction: Vec3): SheetTop | null;
}

export interface Ground {
  /** The ground point in frame 4's axes. */
  point: Vec3;
  /** The drawn ground's height above the reference ellipsoid, meters: the base, or the top of solid ice over it; 0 when nothing is loaded. */
  elevation: number;
  /** Whether a surface tile gave it, or the reference ellipsoid stood in. */
  loaded: boolean;
}

/** The ground on the geodetic normal through a position, the reference ellipsoid when no tile is loaded there. */
export function groundUnder(source: SurfaceSource, position: Vec3): Ground {
  const { lat, lon } = fromPosition(position);
  const direction = toDirection(lat, lon);
  const s = source.surfaceHeight(EARTH_FRAME, direction);
  let elevation = s && Number.isFinite(s.height) ? s.height : 0;
  if (s !== null && source.layers && source.sheetTop) {
    for (const layer of source.layers()) {
      if (layer.kind !== "sheet") continue;
      const top = source.sheetTop(EARTH_FRAME, layer.id, direction);
      if (top && top.state === "solid" && Number.isFinite(top.height)) elevation = Math.max(elevation, top.height);
    }
  }
  return { point: toPosition({ lat, lon, height: elevation }), elevation, loaded: s !== null };
}
