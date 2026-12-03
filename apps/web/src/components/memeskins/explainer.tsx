"use client";
import { useEffect, useRef } from "react";

// The one-tap explainer on a part's page: a receipt that prints out under "For the uninitiated".
// It is a native <details>, so it opens without script and is announced as expanded or collapsed.
// A link ending in #why (from the home page) opens it on arrival.
export function Explainer({ partNo, head, pos, def, say }: { partNo: string; head: string; pos: string; def: string; say: string }) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const open = () => { if (window.location.hash === "#why" && details.current) details.current.open = true; };
    open(); window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return <details className="ms-why-d" id="why" ref={details}>
    <summary className="ms-why"><span>For the uninitiated</span><span className="ms-why-i" aria-hidden="true" /></summary>
    <div className="ms-receipt-w"><div className="ms-receipt">
      <p className="ms-receipt-h ms-mono muted"><span>FOR THE UNINITIATED</span><span>{partNo}</span></p>
      <p><span className="ms-hw">{head}</span> <span className="ms-mono muted">({pos})</span></p>
      <p>{def}</p>
      <p className="ms-say ms-mono">say it like this: “{say}”</p>
    </div></div>
  </details>;
}
