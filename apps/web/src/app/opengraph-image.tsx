import { renderShareCard, SHARE_IMAGE_ALT, SHARE_SIZE } from "@/lib/seo/share-card";

// Rendered once at build time from brand type and geometry (src/lib/seo/share-card.tsx).
export const alt = SHARE_IMAGE_ALT;
export const size = SHARE_SIZE;
export const contentType = "image/png";
export default function Image() { return renderShareCard(); }
