import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { cartCapabilities } from "@/components/commerce/cart-capabilities";
import { CartView } from "@/components/commerce/cart-styled";
import { privatePageMetadata } from "@/lib/seo/metadata";
export const metadata = privatePageMetadata("Checkout");
export const dynamic = "force-dynamic";

// M4 S11. With the D14 gate closed this is the same 404 as any unknown page and renders nothing of checkout.
export default function Checkout() {
  const capabilities = cartCapabilities(process.env);
  if (!capabilities) notFound();
  return <CartView capabilities={capabilities} storefrontId={activeBrand().id} />;
}
