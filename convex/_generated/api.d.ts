/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as access from "../access.js";
import type * as admission from "../admission.js";
import type * as backup from "../backup.js";
import type * as extensions from "../extensions.js";
import type * as financial from "../financial.js";
import type * as financialGrants from "../financialGrants.js";
import type * as financialMaintenance from "../financialMaintenance.js";
import type * as idempotency from "../idempotency.js";
import type * as stripeConnections from "../stripeConnections.js";
import type * as tally from "../tally.js";
import type * as workspace from "../workspace.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  admission: typeof admission;
  backup: typeof backup;
  extensions: typeof extensions;
  financial: typeof financial;
  financialGrants: typeof financialGrants;
  financialMaintenance: typeof financialMaintenance;
  idempotency: typeof idempotency;
  stripeConnections: typeof stripeConnections;
  tally: typeof tally;
  workspace: typeof workspace;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
