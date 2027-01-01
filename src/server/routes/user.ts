import { RepositoryStatus } from "../../core/types";
import { pickerConnection, repositoryListPage } from "../../core/user-repository-list";
import AnonymousError from "../../core/AnonymousError";
import { BillingDraft } from "../../core/billing/models";
import { cancelAccountBilling } from "../../core/billing/stripe";
import { allowance, releaseTerminalAllocations } from "../../core/billing/quotas";
import { notificationEmail } from "../../core/owner-notifications";
import DashboardName from "../../core/model/dashboard-name";
import { dashboardSummary } from "./dashboard-summary";
import { connectionCSRF, revokeGrant } from "./github-app";
import CredentialModel from "../../core/model/credentials/credentials.model";
import * as express from "express";
import config from "../../config";
import { ensureAuthenticated } from "./connection";
import { explicitErrorStatus, handleError, getUser, isOwnerOrAdmin } from "./route-utils";
import UserModel from "../../core/model/users/users.model";
import AnonymizedRepositoryModel from "../../core/model/anonymizedRepositories/anonymizedRepositories.model";
import AnonymizedPullRequestModel from "../../core/model/anonymizedPullRequests/anonymizedPullRequests.model";
import AnonymizedGistModel from "../../core/model/anonymizedGists/anonymizedGists.model";
import User from "../../core/User";
import FileModel from "../../core/model/files/files.model";
import { isConnected } from "../database";
import { octokit } from "../../core/GitHubUtils";
import { createLogger, serializeError } from "../../core/logger";
import { projectNameKey, saveProjectName } from "./project-names";

const logger = createLogger("user");

const router = express.Router();

// user needs to be connected for all user API
router.use(ensureAuthenticated);

router.get("/logout", async (req, res) => {
  try {
    req.logout((error) => {
      if (error) {
        logger.error("logout failed", serializeError(error));
      }
    });
    res.redirect("/");
  } catch (error) {
    handleError(error, res, req);
  }
});

router.get("/", async (req, res) => {
  try {
    const user = await getUser(req);
    const showEmailPrompt = !!(config.RESEND_API_KEY && config.EMAIL_FROM) &&
      !notificationEmail(user.model.emails, user.model.notificationEmail) && !user.model.emailPromptNever && !req.session.emailPromptDismissed;
    if (showEmailPrompt) {
      connectionCSRF(req);
      await new Promise<void>((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
    }
    res.set("Cache-Control", "no-store");
    res.json({
      showEmailPrompt,
      emailPromptCSRF: showEmailPrompt ? req.session.githubConnectionCSRF : undefined,
      notificationEmail: notificationEmail(user.model.emails, user.model.notificationEmail),
      emailNotificationsEnabled: !!(config.RESEND_API_KEY && config.EMAIL_FROM),
      username: user.username,
      photo: user.photo,
      isAdmin: user.isAdmin,
    });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.get("/dashboard", async (req, res) => {
  try { res.json(await dashboardSummary(await getUser(req), req.query)); }
  catch (error) { handleError(error, res, req); }
});

router.get("/quota", async (req, res) => {
  try {
    const user = await getUser(req);
    let ready = await user.quotaRepositories();
    const limits = config.BILLING_ENABLED ? await allowance(user.id) : null;
    if (limits) {
      const funded = [];
      for (const repository of ready) {
        if ((await allowance(user.id, repository.repoId, repository.conference)).scope === limits.scope) funded.push(repository);
      }
      ready = funded;
    }

    let totalStorage = 0;
    let totalFiles = 0;
    const uncachedIds: string[] = [];
    for (const r of ready) {
      const cached = r.size;
      if (cached && (cached.file > 0 || r.sizeComputedAt) && cached.storage != null) {
        totalStorage += cached.storage;
        totalFiles += cached.file;
      } else {
        uncachedIds.push(r.repoId);
      }
    }

    if (uncachedIds.length) {
      const uncachedSet = new Set(uncachedIds);
      const agg = await FileModel.aggregate([
        { $match: { $or: ready.filter(r => uncachedSet.has(r.repoId)).map(r => ({ repoId: r.repoId, treeGeneration: r.treeGeneration || { $exists: false } })) } },
        {
          $group: {
            _id: "$repoId",
            storage: { $sum: "$size" },
            file: { $sum: 1 },
          },
        },
      ]);
      const byId = new Map<string, { storage: number; file: number }>();
      for (const row of agg) {
        byId.set(row._id, { storage: row.storage || 0, file: row.file || 0 });
      }
      for (const r of ready) {
        if (!uncachedSet.has(r.repoId)) continue;
        const size = byId.get(r.repoId) || { storage: 0, file: 0 };
        totalStorage += size.storage;
        totalFiles += size.file;
        r.size = size;
        r.sizeComputedAt = new Date();
      }
      if (isConnected) {
        await Promise.all(
          ready
            .filter((r) => uncachedSet.has(r.repoId))
            .map((r) =>
              AnonymizedRepositoryModel.updateOne(
                { _id: r._id, status: RepositoryStatus.READY, treeGeneration: r.treeGeneration || { $exists: false },
                  fileMetadataRevision: r.fileMetadataRevision || { $exists: false } },
                { $set: { size: r.size, sizeComputedAt: r.sizeComputedAt } }
              ).exec()
            )
        );
      }
    }

    const reserved = limits ? await releaseTerminalAllocations(limits.scope) : null;
    res.json({
      storage: {
        unit: limits ? "bytes" : "legacy",
        used: reserved ? reserved.allocations.reduce((sum, entry) => sum + (entry.bytes || 0), 0) : totalStorage,
        total: limits?.storage ?? config.DEFAULT_QUOTA,
      },
      file: {
        used: totalFiles,
        total: 0,
      },
      repository: {
        used: reserved ? reserved.allocations.length : ready.length,
        total: limits?.repositories ?? 20,
      },
    });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/project-name", async (req, res) => {
  try {
    const user = await getUser(req);
    res.json({ name: await saveProjectName(user, req.body) });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.get("/default", async (req, res) => {
  try {
    const user = await getUser(req);

    res.json(user.default);
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/default", async (req, res) => {
  try {
    const user = await getUser(req);

    const d = req.body;
    user.model.default = d;

    await UserModel.updateOne(
      { _id: user.model._id },
      { $set: { default: d } }
    ).exec();
    res.send("ok");
  } catch (error) {
    handleError(error, res, req);
  }
});

// Delete the account: remove all anonymized content owned by the user,
// best-effort revoke the GitHub OAuth grant, and scrub personal data from
// the user record (#741). The record itself is kept (with a placeholder
// username) so removed repoIds stay reserved and owner references remain
// resolvable.
router.delete("/", async (req, res) => {
  try {
    const user = await getUser(req);
    if (config.BILLING_ENABLED) await cancelAccountBilling(user.id);
    if (isConnected) await BillingDraft.deleteMany({ owner: user.id });

    const repositories = (await user.getRepositories()).filter(
      (r) => r.owner.id === user.model.id && r.status !== "removed"
    );
    for (const repo of repositories) {
      await repo.remove();
    }
    for (const pullRequest of await user.getPullRequests()) {
      if (pullRequest.status !== "removed") await pullRequest.remove();
    }
    for (const gist of await user.getGists()) {
      if (gist.status !== "removed") await gist.remove();
    }

    // Removal keeps anonymized records as tombstones, so explicitly erase the
    // duplicated OAuth credentials stored on each source record.
    await Promise.all([
      AnonymizedRepositoryModel.updateMany(
        { owner: user.model._id },
        { $unset: { "source.accessToken": "", accessToken: "" } }
      ).exec(),
      AnonymizedPullRequestModel.updateMany(
        { owner: user.model._id },
        { $unset: { "source.accessToken": "", accessToken: "" } }
      ).exec(),
      AnonymizedGistModel.updateMany(
        { owner: user.model._id },
        { $unset: { "source.accessToken": "", accessToken: "" } }
      ).exec(),
    ]);

    // Removing one account must not uninstall a shared organization installation.
    for (const provider of ["github", "github-app-user"] as const) {
      try { await revokeGrant(user.id, provider); }
      catch (error) { logger.warn("grant revocation failed", serializeError(error)); }
    }

    await CredentialModel.deleteMany({ ownerId: user.model._id });
    if (isConnected) await DashboardName.deleteMany({ owner: user.model._id });

    await UserModel.updateOne(
      { _id: user.model._id },
      {
        $set: {
          status: "removed",
          username: `deleted-${user.model._id}`,
          emails: [],
          apiTokens: [],
          repositories: [],
        },
        $unset: {
          notificationEmail: "",
          emailPromptNever: "",
          accessAlertAfter: "",
          accessTokens: "",
          accessTokenDates: "",
          externalIDs: "",
          photo: "",
          default: "",
          projectNames: "",
        },
      }
    ).exec();

    logger.info("account removed", { userId: user.model.id });
    req.logout((error) => {
      if (error) {
        logger.error("logout after account removal failed", serializeError(error));
      }
      res.json({ status: "ok" });
    });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.get(
  "/anonymized_repositories",
  async (req, res) => {
    try {
      const user = await getUser(req);
      res.json(
        (await user.getRepositories()).map((x) => {
          const json = x.toJSON() as Record<string, unknown>;
          json.role = x.owner.id === user.model.id ? "owner" : "coauthor";
          json.projectName = user.model.projectNames?.get(projectNameKey("repo", x.repoId));
          return json;
        })
      );
    } catch (error) {
      handleError(error, res, req);
    }
  }
);
router.get(
  "/anonymized_gists",
  async (req, res) => {
    try {
      const user = await getUser(req);
      res.json(
        (await user.getGists()).map((x) => {
          return { ...x.toJSON(), projectName: user.model.projectNames?.get(projectNameKey("gist", x.gistId)) };
        })
      );
    } catch (error) {
      handleError(error, res, req);
    }
  }
);
router.get(
  "/anonymized_pull_requests",
  async (req, res) => {
    try {
      const user = await getUser(req);
      res.json(
        (await user.getPullRequests()).map((x) => {
          return { ...x.toJSON(), projectName: user.model.projectNames?.get(projectNameKey("pr", x.pullRequestId)) };
        })
      );
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

// search GitHub users (used by the coauthor picker)
router.get(
  "/search/github-users",
  async (req, res) => {
    try {
      const user = await getUser(req);
      const q = (req.query.q as string) || "";
      if (!q || q.length < 2) {
        return res.json([]);
      }
      const oct = octokit(await user.getAccessToken());
      const r = await oct.search.users({ q, per_page: 10 });
      res.json(
        r.data.items.map((u) => ({
          username: u.login,
          githubId: String(u.id),
          photo: u.avatar_url,
        }))
      );
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

export async function getAllRepositories(user: User, force: boolean) {
  const repos = await user.getGitHubRepositories({ force }).catch(error => {
    // Normalize confirmed GitHub credential denial only at this provider boundary.
    // Preserve App-specific reconnect errors and all permission/rate-limit failures.
    if (!(error instanceof AnonymousError) && explicitErrorStatus(error) === 401) {
      throw new AnonymousError("token_expired", { httpStatus: 401, cause: error });
    }
    throw error;
  });
  return repos.map((x) => {
    return {
      fullName: x.fullName,
      id: x.id,
    };
  });
}
router.get("/repository_picker", async (req, res) => {
  try {
    const user = await getUser(req);
    const cursor = req.query.cursor === undefined ? 0 : Number(req.query.cursor);
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const connection = req.query.connection;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > 1000000 || query.length > 200
        || (connection !== undefined && connection !== "oauth" && connection !== "github-app")) {
      res.status(400).json({ error: "Invalid repository search" });
      return;
    }
    // Served from the stored list; GitHub is only asked when it is empty,
    // forced, or stale after an installation change.
    const list = await pickerConnection(user.id, connection);
    if (!list) { res.status(401).json({ error: "GitHub connection required" }); return; }
    res.set("Cache-Control", "no-store");
    res.json(await repositoryListPage(user.id, list, { cursor, query, force: req.query.force === "1" }));
  } catch (error) { handleError(error, res, req); }
});

router.get(
  "/all_repositories",
  async (req, res) => {
    try {
      const user = await getUser(req);
      res.json(await getAllRepositories(user, req.query.force == "1"));
    } catch (error) {
      handleError(error, res, req);
    }
  }
);
router.get(
  "/:username/all_repositories",
  async (req, res) => {
    try {
      const loggedUser = await getUser(req);
      isOwnerOrAdmin([req.params.username], loggedUser);
      const model = await UserModel.findOne({ username: req.params.username });
      if (!model) {
        throw new Error("User not found");
      }
      const user = new User(model);
      res.json(await getAllRepositories(user, req.query.force == "1"));
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

export default router;
