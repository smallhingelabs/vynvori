import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { productionGateOpen } from "@/server/production-runtime";
import { OrderApp } from "@/production/ui/order-app";
import { isOrderId } from "@/production/ui/order-model";
import "@/production/ui/order.css";
export const metadata = privatePageMetadata("Your order");
export const dynamic = "force-dynamic";
// M5 S10. Closed (the default): the page does not exist (404), the same answer as any other unknown path. Open (flag production.customer_routes, never production):
// one order of the signed-in customer, read through the S10 order routes. An id that is not an order id is a 404 before anything is read; whether the order is the
// caller's is the route's uniform 404.
export default async function OrderPage({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const { id } = await params;
  if (!productionGateOpen(process.env) || !isOrderId(id)) notFound();
  return <OrderApp key={id} orderId={id} />;
}
