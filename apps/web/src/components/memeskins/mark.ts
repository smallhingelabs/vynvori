// The memeskins mark for icons and the share card: a white M on a carbon tile with the password strip across its foot.
// Straight-edged polygons only, so the dependency-free icon generator (src/lib/brand-raster.ts) can draw it.
import type { Mark } from "@/lib/brand-raster";

export const MS_MARK_M = [[10, 12], [29, 12], [50, 43], [71, 12], [90, 12], [90, 60], [73, 60], [73, 37], [57, 60], [43, 60], [27, 37], [27, 60], [10, 60]] as const;
export const MS_MARK_STRIP = [[0, 68], [100, 68], [100, 90], [0, 90]] as const;
export const MS_MARK: Mark = {
  view: [100, 100],
  colours: { tile: [0x0e, 0x0e, 0x0e], mark: [0xff, 0xff, 0xff], accent: [0x24, 0x40, 0xff] },
  layers: [{ polygons: [MS_MARK_M], colour: "mark" }, { polygons: [MS_MARK_STRIP], colour: "accent" }],
};
export const points = (polygon: readonly (readonly [number, number])[]) => polygon.map(point => point.join(",")).join(" ");
