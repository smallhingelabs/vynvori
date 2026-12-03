"use client";
import { type ReactNode, useRef } from "react";

// The catalogue filters on a phone: the same rail of links, in a sheet that rises from the bottom edge.
// The links change the list behind the sheet; "Show parts" closes it. Escape and the close button also close it.
export function FilterSheet({ label, showLabel, children }: { label: string; showLabel: string; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="button ms-fbar-open" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>{label}</button>
    <dialog ref={dialog} className="ms-sheet" aria-labelledby="ms-flt-t">
      <div className="ms-dlg-h"><h2 className="meta" id="ms-flt-t">Filter the catalogue</h2><button type="button" className="ms-x" aria-label="Close filters" onClick={() => dialog.current?.close()}>×</button></div>
      <div className="ms-flt-body">{children}</div>
      <div className="ms-sheet-foot"><button type="button" className="button button-primary" onClick={() => dialog.current?.close()}>{showLabel}</button></div>
    </dialog>
  </>;
}
