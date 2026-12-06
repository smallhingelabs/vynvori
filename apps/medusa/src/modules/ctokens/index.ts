import { ModuleProvider, Modules } from "@medusajs/framework/utils";
import CtokensProviderService from "./service";
// Payments P4: registered by src/payments/providers.ts only on the commerce sandbox with complete ctokens configuration.
export default ModuleProvider(Modules.PAYMENT, { services: [CtokensProviderService] });
