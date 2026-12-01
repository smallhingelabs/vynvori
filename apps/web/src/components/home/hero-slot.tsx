"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { foldSheet, peelPath, type Point } from "@/lib/peel-geometry";
import { HOUSE_ART, Tee } from "./tee";

const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const fmt = (poly: readonly Point[]) => poly.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
const motionOK = () => typeof window !== "undefined" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// The home hero: a house design sits in the print slot under a sheet of transfer film.
// The film peels by itself, by dragging its corner, or by pressing the corner button. "Try another" snaps the next sample in.
// Sample art only: nothing here uploads, saves or prices anything.
export function HeroSlot() {
  const [index, setIndex] = useState(0), [peeled, setPeeled] = useState(false), [snaps, setSnaps] = useState(0);
  const host = useRef<HTMLSpanElement>(null), svg = useRef<SVGSVGElement>(null), handle = useRef<HTMLButtonElement>(null);
  const state = useRef({ t: 0, raf: 0, done: false, touched: false, q: [0, 0] as Point, lifted: 0 });
  const art = HOUSE_ART[index] ?? HOUSE_ART[0];

  const draw = useCallback((q: Point) => {
    const el = host.current, s = svg.current; if (!el || !s || state.current.done) return;
    const W = el.clientWidth || 1, H = el.clientHeight || 1, f = foldSheet(W, H, q);
    state.current.q = q; state.current.lifted = f.lifted;
    s.setAttribute("viewBox", `0 0 ${W} ${H}`);
    s.querySelector(".peel-tint")?.setAttribute("points", fmt(f.keep));
    s.querySelector(".peel-gloss")?.setAttribute("points", fmt(f.keep));
    s.querySelector(".peel-flap")?.setAttribute("points", fmt(f.flap));
    s.querySelector(".peel-shadow")?.setAttribute("points", fmt(f.flap.map((p): Point => [p[0] + f.normal[0] * 10 + 4, p[1] + f.normal[1] * 10 + 8])));
    const edge = s.querySelector(".peel-edge");
    const [c0, c1] = f.cut;
    if (edge && c0 && c1) { edge.setAttribute("x1", `${c0[0]}`); edge.setAttribute("y1", `${c0[1]}`); edge.setAttribute("x2", `${c1[0]}`); edge.setAttribute("y2", `${c1[1]}`); edge.removeAttribute("visibility"); }
    else edge?.setAttribute("visibility", "hidden");
    if (handle.current) { handle.current.style.left = `${Math.min(Math.max(q[0], -20), W)}px`; handle.current.style.top = `${Math.min(Math.max(q[1], -20), H)}px`; }
    if (f.lifted > 0.995) { state.current.done = true; cancelAnimationFrame(state.current.raf); setPeeled(true); }
  }, []);

  const tween = useCallback((dur: number, step: (e: number) => void, ease = (k: number) => 1 - (1 - k) ** 3) => {
    cancelAnimationFrame(state.current.raf); const t0 = performance.now();
    const tick = (now: number) => { const k = Math.min((now - t0) / dur, 1); step(ease(k)); if (k < 1 && !state.current.done) state.current.raf = requestAnimationFrame(tick); };
    state.current.raf = requestAnimationFrame(tick);
  }, []);

  const pathAt = useCallback((t: number): Point => { const el = host.current; return peelPath(t, el?.clientWidth ?? 1, el?.clientHeight ?? 1); }, []);
  const peelAway = useCallback((dur: number) => {
    if (!motionOK() || dur <= 1) { state.current.done = true; setPeeled(true); return; }
    const a = state.current.t;
    tween(dur, e => { state.current.t = a + (1 - a) * e; draw(pathAt(state.current.t)); }, k => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2));
  }, [draw, pathAt, tween]);

  useEffect(() => {
    const st = state.current;
    if (!motionOK()) { st.done = true; setPeeled(true); return; }
    const el = host.current; if (!el) return;
    draw([el.clientWidth, el.clientHeight]);
    // The hint and the self-peel only run if the visitor has not already taken the corner.
    const hint = window.setTimeout(() => { if (!st.touched) tween(420, e => { st.t = 0.08 * e; draw(pathAt(st.t)); }); }, 700);
    const auto = window.setTimeout(() => { if (!st.done && !st.touched) peelAway(900); }, 2600);
    const onResize = () => { if (!st.done) draw(pathAt(st.t)); };
    window.addEventListener("resize", onResize);
    return () => { window.clearTimeout(hint); window.clearTimeout(auto); cancelAnimationFrame(st.raf); window.removeEventListener("resize", onResize); };
  }, [draw, pathAt, peelAway, tween]);

  // Dragging the corner: pointer capture, flick or 40% lifted completes the peel, otherwise it springs back.
  const drag = useRef({ on: false, moved: false, last: { p: [0, 0] as Point, t: 0 }, vel: [0, 0] as Point });
  const local = (e: React.PointerEvent): Point => { const r = host.current?.getBoundingClientRect(); return r ? [e.clientX - r.left, e.clientY - r.top] : [0, 0]; };
  const onDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (drag.current.on || state.current.done) return;
    state.current.touched = true; cancelAnimationFrame(state.current.raf); e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { on: true, moved: false, last: { p: local(e), t: e.timeStamp }, vel: [0, 0] };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current; if (!d.on) return;
    const p = local(e), dt = Math.max(1, e.timeStamp - d.last.t), el = host.current;
    d.vel = [(p[0] - d.last.p[0]) / dt, (p[1] - d.last.p[1]) / dt]; d.last = { p, t: e.timeStamp }; d.moved = true;
    draw([Math.min(p[0], (el?.clientWidth ?? 1) - 2), Math.min(p[1], (el?.clientHeight ?? 1) - 2)]);
  };
  const onUp = () => {
    const d = drag.current; if (!d.on) return; d.on = false; if (!d.moved) return;
    const q0 = state.current.q, el = host.current, W = el?.clientWidth ?? 1, H = el?.clientHeight ?? 1;
    if (state.current.lifted > 0.4 || (Math.hypot(d.vel[0], d.vel[1]) > 0.9 && d.vel[0] < 0)) {
      const dir: Point = [q0[0] - W, q0[1] - H], L = Math.hypot(dir[0], dir[1]) || 1, far = (W + H) * 2.4;
      tween(360, e => draw([q0[0] + (dir[0] / L) * far * e, q0[1] + (dir[1] / L) * far * e]));
    } else { const r = pathAt(0.06); state.current.t = 0.06; tween(320, e => draw([q0[0] + (r[0] - q0[0]) * e, q0[1] + (r[1] - q0[1]) * e])); }
  };
  const onClick = () => { if (drag.current.moved) { drag.current.moved = false; return; } state.current.touched = true; peelAway(motionOK() ? 520 : 1); };

  // "Try another": the next sample drops into the slot and settles; the zone outline flashes once.
  const stage = useRef<HTMLDivElement>(null);
  const next = () => { setIndex(i => (i + 1) % HOUSE_ART.length); setSnaps(n => n + 1); };
  useEffect(() => {
    if (!snaps || !motionOK()) return;
    const root = stage.current;
    root?.querySelector(".art-wrap")?.animate([{ transform: "translate(-50%,-62%) scale(1.08)", opacity: 0 }, { transform: "translate(-50%,-50%) scale(1)", opacity: 1 }], { duration: 260, easing: EASE_OUT });
    root?.querySelector(".tee-pic .zone")?.animate([{ outlineColor: "var(--accent)" }, { outlineColor: "transparent" }], { duration: 420, easing: "ease-out" });
  }, [snaps]);

  return <div className="hs-stage" ref={stage}>
    <Tee art={art} artKey={index} className="tee-hero" preload overlay={peeled ? null : <span className="peel-host" ref={host}>
      <svg className="peel" ref={svg} aria-hidden="true"><defs>
        <linearGradient id="hs-gloss" x1="0" y1="0" x2="1" y2="1"><stop offset="0" className="pg0" /><stop offset=".22" className="pg1" /><stop offset=".34" className="pg0" /><stop offset=".58" className="pg2" /><stop offset=".7" className="pg0" /><stop offset="1" className="pg1" /></linearGradient>
        <linearGradient id="hs-back" x1="1" y1="1" x2="0" y2="0"><stop offset="0" className="pb0" /><stop offset=".12" className="pb1" /><stop offset=".5" className="pb2" /><stop offset="1" className="pb3" /></linearGradient>
        <filter id="hs-soft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="9" /></filter></defs>
        <polygon className="peel-tint" /><polygon className="peel-gloss" fill="url(#hs-gloss)" /><polygon className="peel-shadow" filter="url(#hs-soft)" /><polygon className="peel-flap" fill="url(#hs-back)" /><line className="peel-edge" visibility="hidden" />
      </svg>
      <button type="button" ref={handle} className="peel-handle" aria-label="Peel the transfer film off the print" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onClick={onClick} />
    </span>} />
    <p className="hs-tag meta">{art.name} · sample art</p>
    <div className="hs-ctl"><button type="button" className="chip" onClick={next}>Try another</button><span className="slot-tag">Sample art</span></div>
    <p className="sr-only" aria-live="polite">{snaps ? `${art.name} is on the shirt.` : ""}</p>
  </div>;
}
