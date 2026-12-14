/**
 * Console-facing route module for bridge management.
 *
 * The HTTP handler here is only mountable by the existing console server with
 * its `authorize(req)` adapter (Bearer + Host/Origin checks); this module never
 * installs a second server, never relaxes auth, and never reads credentials.
 */
export {
  BRIDGE_API_PREFIX,
  createBridgeRoutes,
  routeBridgeApi,
  default as defaultBridgeRoutes,
} from "../../server/bridge-routes.js";

export const BRIDGE_CONSOLE_ROUTE_DESCRIPTION = Object.freeze({
  prefix: "/api/bridges",
  auth: "requires existing server authorize(req): Bearer + Host/Origin",
  routes: Object.freeze([
    "GET /api/bridges",
    "GET /api/bridges/legacy-import",
    "POST /api/bridges/legacy-import/:sourceKey",
    "POST /api/bridges/transfer-account",
    "GET /api/bridges/accounts",
    "GET|PATCH|DELETE /api/bridges/:moduleId",
    "POST /api/bridges/:moduleId/enable|disable",
    "GET|POST /api/bridges/:moduleId/instances",
    "GET|PATCH|DELETE /api/bridges/:moduleId/instances/:instanceId",
  ]),
});
