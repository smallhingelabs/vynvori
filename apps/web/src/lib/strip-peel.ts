// The "password" strip on the memeskins home page: a straight band of tape peeled from its right end.
// The fold is a line leaning at a fixed angle that sweeps right to left. Everything right of it has lifted and is drawn
// mirrored across the fold (the flap). Pure geometry, no DOM. See components/memeskins/password-figure.tsx.

/** The lean of the fold line, measured from the strip's long edge. */
export const FOLD_ANGLE = (74 * Math.PI) / 180;
const FAR = 2000, WIDE = 9000;

export type StripFold = {
  /** clip-path for the part still stuck down (left of the fold). */
  readonly front: string;
  /** clip-path for the lifted part, applied before it is mirrored. */
  readonly flap: string;
  /** transform-origin and matrix that mirror the lifted part across the fold. */
  readonly origin: string;
  readonly matrix: string;
  /** Where the fold crosses the strip's middle line, in px from the left edge. */
  readonly foldX: number;
};

/** progress 0 is flat; 1 is fully off. Returns null while flat, because nothing needs clipping. */
export function stripFold(width: number, height: number, progress: number): StripFold | null {
  if (!(progress > 0)) return null;
  const W = Math.max(width, 1), H = Math.max(height, 1), slope = Math.tan(FOLD_ANGLE), reach = H / 2 / slope;
  // The fold starts just past the right end and ends just past the left end, so both corners clear the strip.
  const foldX = W + reach - progress * (W + 2 * reach);
  const at = (y: number) => foldX + (y - H / 2) / slope;
  const top = `${at(-FAR).toFixed(2)}px ${-FAR}px`, bottom = `${at(H + FAR).toFixed(2)}px ${H + FAR}px`;
  const c = Math.cos(2 * FOLD_ANGLE), s = Math.sin(2 * FOLD_ANGLE);
  return {
    front: `polygon(${top},${bottom},${-WIDE}px ${H + FAR}px,${-WIDE}px ${-FAR}px)`,
    flap: `polygon(${top},${bottom},${WIDE}px ${H + FAR}px,${WIDE}px ${-FAR}px)`,
    origin: `${foldX.toFixed(2)}px ${(H / 2).toFixed(2)}px`,
    // Reflection across a line at FOLD_ANGLE through the origin.
    matrix: `matrix(${c.toFixed(5)},${s.toFixed(5)},${s.toFixed(5)},${(-c).toFixed(5)},0,0)`,
    foldX,
  };
}

/** Drag distance to progress: the strip follows the finger a little slower than 1:1 so a full peel needs a real pull. */
export function dragProgress(dragLeftPx: number, width: number): number {
  return Math.min(1.02, Math.max(0, dragLeftPx / (Math.max(width, 1) * 1.25)));
}

/** A released drag finishes the peel from this point on; below it the strip settles back. */
export const PEEL_COMMIT = 0.4;
