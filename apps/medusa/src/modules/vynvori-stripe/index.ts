import { ModuleProvider, Modules } from "@medusajs/framework/utils";
import VynvoriStripeProviderService from "./service";
// Payments P2: registered by medusa-config.ts only on the commerce sandbox with complete card configuration (ADR-0029 D11).
export default ModuleProvider(Modules.PAYMENT, { services: [VynvoriStripeProviderService] });
