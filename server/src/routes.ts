// Every route of the API, in one list. The router matches them in this order.

import { accountRoutes } from "./accounts/routes.ts";
import { fileRoutes } from "./files/routes.ts";
import type { Route } from "./http/route.ts";
import { mailRoutes } from "./mail/routes.ts";
import { sessionRoutes } from "./sessions/routes.ts";
import { systemRoutes } from "./system/routes.ts";
import { workspaceRoutes } from "./workspaces/routes.ts";

export const ROUTES: Route[] = [];
ROUTES.push(...systemRoutes(() => ROUTES), ...accountRoutes, ...sessionRoutes, ...workspaceRoutes, ...fileRoutes, ...mailRoutes);
