import { Fragment, type ReactNode } from "react";
import { HOUSE_ART } from "@/components/home/tee";

// Missing values stay visible as slots (AGENTS.md: no invented prices, measurements, fabric weights or policies).
export function Slot({ children }: { children: string }) {
  return <span className="slot">[ {children} ]<span className="sr-only"> not set yet</span></span>;
}
export const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;

/** Content names house designs by key; the artwork stays in code. */
export const ART_BY_KEY = { rupture: HOUSE_ART[0], orbit: HOUSE_ART[1], chromatic: HOUSE_ART[2] } as const;

/** Lines of a heading, each on its own row. */
export function BrokenLines({ lines }: { lines: readonly string[] }): ReactNode {
  return lines.map((line, index) => index === 0 ? line : <Fragment key={line}><br />{" "}{line}</Fragment>);
}
