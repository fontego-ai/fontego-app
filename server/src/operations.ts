// Every operation of the API, in one list. The router matches their routes in this order.

import { accountOperations } from "./accounts/operations.ts";
import { tokenOperations } from "./accounts/token-operations.ts";
import { activityOperations } from "./activity/operations.ts";
import { adminOperations } from "./admin/operations.ts";
import { storageOperations } from "./admin/storage.ts";
import { extensionOperations } from "./extensions/operations.ts";
import { fileWriteOperations } from "./files/file-operations.ts";
import { fileOperations } from "./files/operations.ts";
import type { Operation } from "./http/operation.ts";
import { liveOperations } from "./live/operations.ts";
import { mailOperations } from "./mail/operations.ts";
import { oauthOperations } from "./oauth/operations.ts";
import { preferenceOperations } from "./preferences/operations.ts";
import { removalOperations } from "./removals/operations.ts";
import { sessionOperations } from "./sessions/operations.ts";
import { settingOperations } from "./settings/operations.ts";
import { systemOperations } from "./system/operations.ts";
import { conversationOperations } from "./conversations/operations.ts";
import { categoryOperations } from "./workspaces/category-operations.ts";
import { folderOperations } from "./workspaces/folder-operations.ts";
import { iconOperations } from "./workspaces/icon-operations.ts";
import { pathOperations } from "./workspaces/path-operations.ts";
import { workspaceOperations } from "./workspaces/operations.ts";
import { tagOperations } from "./workspaces/tag-operations.ts";

export const OPERATIONS: Operation[] = [];
OPERATIONS.push(...systemOperations(() => OPERATIONS), ...accountOperations, ...sessionOperations, ...oauthOperations, ...tokenOperations, ...workspaceOperations, ...pathOperations, ...folderOperations, ...categoryOperations, ...tagOperations, ...iconOperations, ...fileOperations, ...fileWriteOperations, ...activityOperations, ...conversationOperations, ...mailOperations, ...settingOperations, ...preferenceOperations, ...extensionOperations, ...adminOperations, ...storageOperations, ...removalOperations, ...liveOperations);
