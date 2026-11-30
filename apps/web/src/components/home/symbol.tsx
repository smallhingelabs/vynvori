// The VYNVORI symbol, split into its three marks so the diamond ("the missing piece") can take the accent.
// Paths are the original logo/svg/vynvori-symbol-black.svg path, separated at its subpaths; geometry unchanged.
export const SYMBOL_VIEWBOX = "0 0 1301.64 1000";
export const SYMBOL_DIAMOND = "M597.501,194.296 L727.501,324.296 L857.501,194.296 L727.501,64.296 Z";
export const SYMBOL_V = "M596.251,1000.000 L176.251,0.000 L0.000,0.000 L420.000,1000.000 Z";
export const SYMBOL_Y = "M519.105,179.375 L305.834,179.375 L646.251,579.866 L646.251,1000.000 L808.751,1000.000 L808.751,579.866 L1301.636,0.000 L1088.365,0.000 L727.501,424.546 Z";

export function BrandSymbol({ className, accentDiamond = false }: { className?: string; accentDiamond?: boolean }) {
  return <svg className={className} viewBox={SYMBOL_VIEWBOX} aria-hidden="true" focusable="false">
    <path d={SYMBOL_V} fill="currentColor" /><path d={SYMBOL_Y} fill="currentColor" />
    <path className="sym-d" d={SYMBOL_DIAMOND} fill={accentDiamond ? "var(--accent)" : "currentColor"} />
  </svg>;
}
