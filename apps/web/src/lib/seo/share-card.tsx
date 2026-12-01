// The share card (Open Graph and Twitter) in the Missing Piece look: mineral ground, wide Archivo headline, mono labels,
// and on the right an ink panel with the empty print slot and the logo's diamond dropping into it.
// Brand type and geometry only: no customer art, house art or campaign images (docs/technical/18: share cards only for approved public derivatives).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import { SYMBOL_DIAMOND, SYMBOL_V, SYMBOL_VIEWBOX, SYMBOL_Y } from "@/components/home/symbol";
import { SHARE_IMAGE_ALT } from "./metadata";

export const SHARE_SIZE = { width: 1200, height: 630 } as const;
export { SHARE_IMAGE_ALT };

const INK = "#11110f", MINERAL = "#e8e6df", PAPER = "#f1efe9", MUTED = "#5c5a52", ACCENT = "#ff4a1c";

// Static instances cut from the bundled variable fonts (see ASSET-PROVENANCE.md); the image renderer cannot read woff2 or variable axes.
const font = (file: string) => readFile(path.join(process.cwd(), "src/fonts/og", file));

export async function renderShareCard(): Promise<ImageResponse> {
  const [display, mono] = await Promise.all([font("archivo-og-display.ttf"), font("martian-mono-og.ttf")]);
  const meta = { fontFamily: "Mono", fontSize: 19, letterSpacing: 1.4, textTransform: "uppercase" as const, color: MUTED };
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", background: MINERAL, color: INK }}>
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: 740, padding: "64px 0 60px 72px" }}>
        <div style={{ display: "flex", ...meta }}>Black oversized tee · Your art · Made in Dhaka</div>
        <div style={{ display: "flex", flexDirection: "column", fontFamily: "Display", fontSize: 96, lineHeight: 0.98, letterSpacing: -2, textTransform: "uppercase" }}>
          <span>The piece</span><span>nobody</span><span>else has.</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
          <svg width="58" height="45" viewBox={SYMBOL_VIEWBOX}><path d={SYMBOL_V} fill={INK} /><path d={SYMBOL_Y} fill={INK} /><path d={SYMBOL_DIAMOND} fill={ACCENT} /></svg>
          <span style={{ fontFamily: "Display", fontSize: 26, letterSpacing: 9 }}>VYNVORI</span>
          <span style={{ ...meta, fontSize: 16, marginLeft: 12 }}>Checked by hand</span>
        </div>
      </div>
      <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center", background: INK, position: "relative" }}>
        <svg width="300" height="380" viewBox="0 0 300 380">
          <rect x="2" y="2" width="296" height="376" fill="none" stroke={ACCENT} strokeWidth="3" strokeDasharray="14 10" />
          <path d="M150 96 L196 142 L150 188 L104 142 Z" fill={ACCENT} />
          <path d="M150 210 L150 250 M136 236 L150 250 L164 236" stroke={PAPER} strokeWidth="3" fill="none" opacity="0.55" />
        </svg>
        <div style={{ position: "absolute", left: 40, bottom: 40, display: "flex", ...meta, fontSize: 15, color: PAPER, opacity: 0.7 }}>Print zone · your art here</div>
      </div>
    </div>,
    { ...SHARE_SIZE, fonts: [{ name: "Display", data: display, weight: 800, style: "normal" }, { name: "Mono", data: mono, weight: 500, style: "normal" }] },
  );
}
