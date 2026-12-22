import { registerLayer } from "./layers.js";
import * as controllers from "./admin.js";
import { AdminChart } from "./admin-chart.js";
import { render as adminBilling } from "../partials/admin/billing.htm";
import { render as adminCache } from "../partials/admin/cache.htm";
import { render as adminConferences } from "../partials/admin/conferences.htm";
import { render as adminEmails } from "../partials/admin/emails.htm";
import { render as adminEntityErrors } from "../partials/admin/entityErrors.htm";
import { render as adminErrors } from "../partials/admin/errors.htm";
import { render as adminLogs } from "../partials/admin/logs.htm";
import { render as adminNav } from "../partials/admin/nav.htm";
import { render as adminOverview } from "../partials/admin/overview.htm";
import { render as adminPerformance } from "../partials/admin/performance.htm";
import { render as adminQueues } from "../partials/admin/queues.htm";
import { render as adminRepoTable } from "../partials/admin/repoTable.htm";
import { render as adminRepositories } from "../partials/admin/repositories.htm";
import { render as adminRepository } from "../partials/admin/repository.htm";
import { render as adminUser } from "../partials/admin/user.htm";
import { render as adminUsers } from "../partials/admin/users.htm";

registerLayer("admin", { controllers, components: { AdminChart }, templates: {
  "partials/admin/billing.htm": adminBilling,
  "partials/admin/cache.htm": adminCache,
  "partials/admin/conferences.htm": adminConferences,
  "partials/admin/emails.htm": adminEmails,
  "partials/admin/entityErrors.htm": adminEntityErrors,
  "partials/admin/errors.htm": adminErrors,
  "partials/admin/logs.htm": adminLogs,
  "partials/admin/nav.htm": adminNav,
  "partials/admin/overview.htm": adminOverview,
  "partials/admin/performance.htm": adminPerformance,
  "partials/admin/queues.htm": adminQueues,
  "partials/admin/repoTable.htm": adminRepoTable,
  "partials/admin/repositories.htm": adminRepositories,
  "partials/admin/repository.htm": adminRepository,
  "partials/admin/user.htm": adminUser,
  "partials/admin/users.htm": adminUsers,
} });
