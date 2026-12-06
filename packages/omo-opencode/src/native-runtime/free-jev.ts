import type { ManagerConfig } from "../config/schema/decision-engine"

export function isOfficialFreeJev(config: ManagerConfig["jev"]): boolean {
  return config.authentication === "none" && config.model === "jev-1.13-free" && config.provider_id === "opencode"
    && config.base_url.replace(/\/+$/, "") === "https://opencode.ai/zen/v1"
}
