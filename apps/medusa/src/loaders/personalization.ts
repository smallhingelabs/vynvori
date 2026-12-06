import type { LoaderOptions } from "@medusajs/framework/types";
import { asValue } from "@medusajs/framework/awilix";
import { personalizationConfig } from "../commerce/personalization-config";
import { PERSONALIZATION_SETTINGS_KEY } from "../workflows/vynvori/personalization-settings";

/** M4 S6: registers the personalized-checkout settings only when the sandbox marker and every required value are valid. */
export default async function loadPersonalization({ container }: LoaderOptions) {
  const config = personalizationConfig(process.env);
  if (!config) return;
  container.register({ [PERSONALIZATION_SETTINGS_KEY]: asValue(config) });
}
