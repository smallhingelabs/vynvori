import { activeBrand } from "@/brands";
import { cartCapabilities } from "@/components/commerce/cart-capabilities";
import { CartPreview } from "@/components/commerce/cart-preview";
import { CartView } from "@/components/commerce/cart-styled";
import { privatePageMetadata } from "@/lib/seo/metadata";
export const metadata = privatePageMetadata("Cart");
// The D14 gate is read per request, so a build never freezes it open (M4 S11).
export const dynamic = "force-dynamic";

// Closed (every deploy today): the bag preview, unchanged. Open: the sandbox cart, whose every state is derived from the server.
export default function Cart() {
  const capabilities = cartCapabilities(process.env);
  return capabilities ? <CartView capabilities={capabilities} storefrontId={activeBrand().id} /> : <CartPreview />;
}
