import Image from "next/image";

type Art = { src: string; width: number; height: number; alt: string };
const BODY = "L316 50 L394 124 L352 178 L314 152 L314 404 L86 404 L86 152 L48 178 L6 124 L84 50 Z";

/**
 * The black tee as a flat catalogue drawing, with a print on its chest. A diagram, not a product photo: the outline and
 * the print position are illustrative and claim no supplier geometry.
 */
export function PartsTee({ art, back = false, outline = false, label, sizes = "(max-width: 820px) 45vw, 22vw", preload = false, className = "" }: {
  art?: Art | null; back?: boolean; outline?: boolean; label?: string; sizes?: string; preload?: boolean; className?: string;
}) {
  const neck = back ? "M150 34 C176 45 224 45 250 34" : "M150 34 C172 60 228 60 250 34";
  return <span className={`ms-tee ${className}`} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
    <svg viewBox="0 0 400 430" aria-hidden="true" focusable="false">
      {outline
        ? <path d={`${neck} ${BODY}`} fill="none" stroke="#5a5a55" strokeWidth="2" strokeDasharray="7 6" />
        : <><path d={`${neck} ${BODY}`} fill="#141414" /><path d={neck} fill="none" stroke="#303030" strokeWidth="8" strokeLinecap="round" /><path d="M314 152 L304 94 M86 152 L96 94 M90 394 H310" stroke="#2c2c2c" strokeWidth="1.5" fill="none" /></>}
    </svg>
    {art ? <Image className="ms-tee-art" src={art.src} width={art.width} height={art.height} alt="" sizes={sizes} preload={preload} /> : null}
  </span>;
}
