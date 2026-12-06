import type { RoutingStatus } from "../../native-runtime/routing-profile-rpc"

export function jevLabel(jev: RoutingStatus["jev"]) {
  return jev.free === true ? "Free Jev" : "Configured Jev"
}

export function jevIssue(jev: RoutingStatus["jev"]) {
  return jev.reason ?? (jev.available ? undefined : "Jev is unavailable")
}
