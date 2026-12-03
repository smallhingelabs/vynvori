/** @jsxRuntime automatic */
/** @jsxImportSource react */
// The non-dismissible simulation frame (constraint 4 of M6a-Plan, the "disguise" rule of doc 15).
//
// It renders before the first heading of every mock page and says the Studio is a simulation. It has no close control, no state and no
// way to hide it. The wording is the same for every brand and comes from code (spec-copy.ts), not from the brand content seam.
// `controls` is the slot where SM8 puts the explicit "Advance simulation" control; SM0 leaves it empty.
//
// No stylesheet is imported here: a screen component must render in Node for unit tests. The frame uses the shared `.notice` class and a
// stable `st-sim-frame` hook; step stylesheets are imported by the route or page, never by a screen component.
import type { ReactNode } from "react";
import { STUDIO_MOCK_FRAME } from "../lib/spec-copy";

export function SimulationFrame({ controls, children }: Readonly<{ controls?: ReactNode; children?: ReactNode }>) {
  return <>
    <section className="notice st-sim-frame" aria-label="Simulation notice" data-studio-simulation="true">
      <p className="meta">{STUDIO_MOCK_FRAME.label}</p>
      <p>{STUDIO_MOCK_FRAME.statement}</p>
      <p>{STUDIO_MOCK_FRAME.art}</p>
      {controls ? <div className="st-sim-controls">{controls}</div> : null}
    </section>
    {children}
  </>;
}
