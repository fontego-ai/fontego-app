// Every operation of the API, in one list. The router matches their routes in this order.

import { accountOperations } from "./accounts/operations.ts";
import { adminOperations } from "./admin/operations.ts";
import { fileOperations } from "./files/operations.ts";
import type { Operation } from "./http/operation.ts";
import { mailOperations } from "./mail/operations.ts";
import { sessionOperations } from "./sessions/operations.ts";
import { settingOperations } from "./settings/operations.ts";
import { systemOperations } from "./system/operations.ts";
import { workspaceOperations } from "./workspaces/operations.ts";

export const OPERATIONS: Operation[] = [];
OPERATIONS.push(...systemOperations(() => OPERATIONS), ...accountOperations, ...sessionOperations, ...workspaceOperations, ...fileOperations, ...mailOperations, ...settingOperations, ...adminOperations);
