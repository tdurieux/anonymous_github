import { notifyOwnerAccessProblem, withOwnerAccessRecovery } from "./owner-notifications";
import { isConnected } from "../server/database";
import { expireEmbeddedContent } from "./content-expiration";
import { boundAppToken } from "./github-app";
import { getCredentialToken } from "./credentials";
import { RepositoryStatus } from "./types";
import User from "./User";
import UserModel from "./model/users/users.model";
import Conference from "./Conference";
import ConferenceModel from "./model/conference/conferences.model";
import AnonymousError from "./AnonymousError";
import { IAnonymizedPullRequestDocument } from "./model/anonymizedPullRequests/anonymizedPullRequests.types";
import AnonymizedPullRequestModel from "./model/anonymizedPullRequests/anonymizedPullRequests.model";
import { octokit, ownerGitHubAccessRequired } from "./GitHubUtils";
import { ContentAnonimizer } from "./anonymize-utils";
import { createLogger } from "./logger";

const logger = createLogger("pull-request");

type ReviewComment = NonNullable<IAnonymizedPullRequestDocument["pullRequest"]["reviewComments"]>[number];

/**
 * Group inline review comments into threads: each reply joins the thread of the
 * comment it answers. Threads keep the order of their first comment; GitHub
 * comment ids never leave the server.
 */
export function reviewThreads(comments: ReviewComment[]) {
  const threads: { path: string; line?: number; side?: "LEFT" | "RIGHT"; comments: ReviewComment[] }[] = [];
  const byId = new Map<number, (typeof threads)[number]>();
  const sorted = [...comments].sort((a, b) => new Date(a.creationDate).getTime() - new Date(b.creationDate).getTime());
  for (const comment of sorted) {
    let thread = comment.inReplyTo != null ? byId.get(comment.inReplyTo) : undefined;
    if (!thread) {
      thread = { path: comment.path, line: comment.line ?? undefined, side: comment.side, comments: [] };
      threads.push(thread);
    }
    thread.comments.push(comment);
    if (comment.commentId != null) byId.set(comment.commentId, thread);
  }
  return threads;
}

/**
 * Remove what identifies people from a commit message before the term
 * anonymizer runs: trailers (Signed-off-by, Co-authored-by, ...), e-mail
 * addresses, and the fork owner in merge headlines. Without the origin option,
 * merge headlines also lose their branch names.
 */
export function commitMessage(message: string, opts: { origin: boolean }) {
  const lines = message.split(/\r?\n/)
    .filter((line) => !/^\s*[A-Za-z][A-Za-z-]*-by\s*:/i.test(line))
    .map((line) => line.replace(/<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?/g, "").replace(/\s+$/, ""));
  const merge = lines[0]?.match(/^Merge pull request (#\d+) from (\S+)/);
  if (merge) lines[0] = opts.origin ? `Merge pull request ${merge[1]} from ${merge[2].replace(/^[^/]+\//, "")}` : `Merge pull request ${merge[1]}`;
  else if (/^Merge (remote-tracking )?branch/.test(lines[0] || "")) {
    lines[0] = opts.origin ? lines[0].replace(/ of \S+/, "") : "Merge branch";
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

export default class PullRequest {
  private _model: IAnonymizedPullRequestDocument;
  owner: User;

  constructor(data: IAnonymizedPullRequestDocument) {
    this._model = data;
    this.owner = new User(new UserModel({ _id: data.owner }));
    this.owner.model.isNew = false;
  }

  async getToken() {
    if (this._model.githubAccess?.kind === "github-app") return boundAppToken(this.owner.id, this._model.githubAccess, this._model.source.repositoryFullName);
    const token = await getCredentialToken(this.owner.id, "github", { collection: "anonymizedpullrequests", id: this._model._id });
    if (!token) throw ownerGitHubAccessRequired();
    return token;
  }

  async download() {
    try { await withOwnerAccessRecovery(this.owner.id,
      { kind: "pull-request", id: String(this.model._id) }, () => this.downloadContent(),
      { "source.repositoryFullName": this.model.source.repositoryFullName, "source.pullRequestId": this.model.source.pullRequestId,
        "githubAccess.revision": this.model.githubAccess?.revision ?? { $exists: false } }); }
    catch (error) {
      void notifyOwnerAccessProblem(this.owner.id, error, { kind: "pull-request", id: String(this.model._id) });
      throw error;
    }
  }

  private async downloadContent() {
    logger.info("downloading pull request", {
      pullRequestId: this._model.source.pullRequestId,
    });
    const oct = octokit(await this.getToken());

    const [owner, repo] = this._model.source.repositoryFullName.split("/");
    const pull_number = this._model.source.pullRequestId;

    let prInfo;
    try {
      prInfo = await oct.rest.pulls.get({
        owner,
        repo,
        pull_number,
      });
    } catch (err) {
      if ((err as { status?: number }).status === 404) {
        throw new AnonymousError("pull_request_not_found", {
          httpStatus: 404,
          object: this,
          cause: err as Error,
        });
      }
      throw err;
    }

    const commentsPromise = oct
      .paginate("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner: owner,
        repo: repo,
        issue_number: pull_number,
        per_page: 100,
      })
      .catch((err): Array<{
        body?: string | null;
        created_at: string;
        updated_at: string;
        user?: { login?: string } | null;
      }> => {
        if ((err as { status?: number }).status === 404) {
          logger.warn("PR comments 404, continuing without them", {
            code: "pr_comments_not_found",
            httpStatus: 404,
            pr: `${owner}/${repo}#${pull_number}`,
          });
          return [];
        }
        throw err;
      });

    const diffPromise = oct.rest.pulls.get({
      owner, repo, pull_number,
      mediaType: { format: "diff" },
    });

    // Commits and inline review comments are optional extras: a failure keeps
    // the pull request readable without them.
    const optional = <T>(label: string, promise: Promise<T[]>) =>
      promise.catch((err): T[] => {
        logger.warn(`PR ${label} unavailable, continuing without them`, {
          code: `pr_${label.replace(/ /g, "_")}_unavailable`,
          httpStatus: (err as { status?: number }).status,
          pr: `${owner}/${repo}#${pull_number}`,
        });
        return [];
      });
    const commitsPromise = optional<{
      commit?: { message?: string; author?: { date?: string } | null };
      author?: { login?: string } | null;
    }>("commits", oct.paginate("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", {
      owner, repo, pull_number, per_page: 100,
    }));
    const reviewCommentsPromise = optional<{
      id: number;
      in_reply_to_id?: number;
      path?: string;
      line?: number | null;
      side?: "LEFT" | "RIGHT" | null;
      body?: string;
      created_at: string;
      updated_at: string;
      user?: { login?: string } | null;
    }>("review comments", oct.paginate("GET /repos/{owner}/{repo}/pulls/{pull_number}/comments", {
      owner, repo, pull_number, per_page: 100,
    }));

    const [comments, diff, commits, reviewComments] = await Promise.all([
      commentsPromise, diffPromise, commitsPromise, reviewCommentsPromise,
    ]);

    this._model.pullRequest = {
      diff: diff.data as unknown as string,
      title: prInfo.data.title,
      body: prInfo.data.body || "",
      creationDate: new Date(prInfo.data.created_at),
      updatedDate: new Date(prInfo.data.updated_at),
      draft: prInfo.data.draft,
      merged: prInfo.data.merged,
      mergedDate: prInfo.data.merged_at
        ? new Date(prInfo.data.merged_at)
        : undefined,
      state: prInfo.data.state,
      baseRepositoryFullName: prInfo.data.base.repo.full_name,
      headRepositoryFullName: prInfo.data.head.repo?.full_name,
      author: prInfo.data.user?.login || "",
      baseRef: prInfo.data.base.ref,
      headRef: prInfo.data.head.ref,
      commits: commits.map((c) => ({
        message: c.commit?.message || "",
        author: c.author?.login || "",
        date: c.commit?.author?.date ? new Date(c.commit.author.date) : undefined,
      })),
      reviewComments: reviewComments.map((c) => ({
        commentId: c.id,
        inReplyTo: c.in_reply_to_id,
        path: c.path || "",
        // An outdated comment has no line in the current diff; its
        // original_line would point at an unrelated line, so it goes at the
        // end of its file instead.
        line: c.line ?? undefined,
        side: c.line != null && c.side ? c.side : undefined,
        body: c.body || "",
        author: c.user?.login || "",
        creationDate: new Date(c.created_at),
        updatedDate: new Date(c.updated_at),
      })),
      comments: comments.map((comment) => ({
        body: comment.body || "",
        creationDate: new Date(comment.created_at),
        updatedDate: new Date(comment.updated_at),
        author: comment.user?.login || "",
      })),
    };
  }

  /**
   * Check the status of the pullRequest
   */
  async check() {
    if (
      this._model.options.expirationMode !== "never" &&
      this.status == "ready" &&
      this._model.options.expirationDate
    ) {
      if (this._model.options.expirationDate <= new Date()) {
        await this.markExpired();
      }
    }
    if (
      this.status == "expired" ||
      this.status == "expiring" ||
      this.status == "removing" ||
      this.status == "removed"
    ) {
      throw new AnonymousError("pull_request_expired", {
        object: this,
        httpStatus: 410,
      });
    }
    const fiveMinuteAgo = new Date();
    fiveMinuteAgo.setMinutes(fiveMinuteAgo.getMinutes() - 5);

    if (
      this.status == "preparing" ||
      (this.status == "download" && this._model.statusDate > fiveMinuteAgo)
    ) {
      throw new AnonymousError("pull_request_not_ready", {
        object: this,
        httpStatus: 425,
      });
    }
  }

  /**
   * Update the pullRequest if a new commit exists
   *
   * @returns void
   */
  async updateIfNeeded(opt?: { force: boolean }): Promise<void> {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (
      opt?.force ||
      (this._model.options.update && this._model.anonymizeDate < yesterday)
    ) {
      await this.updateStatus(RepositoryStatus.DOWNLOAD);
      await this.download();
      this._model.anonymizeDate = new Date();
      await this.updateStatus(RepositoryStatus.READY);
      await AnonymizedPullRequestModel.updateOne(
        { _id: this._model._id },
        {
          $set: {
            anonymizeDate: this._model.anonymizeDate,
            pullRequest: this._model.pullRequest,
          },
        }
      ).exec();
    }
  }
  /**
   * Download the require state for the pullRequest to work
   *
   * @returns void
   */
  async anonymize() {
    if (this.status === RepositoryStatus.READY) return;
    await this.updateStatus(RepositoryStatus.PREPARING);
    await this.updateIfNeeded({ force: true });
    await this.updateStatus(RepositoryStatus.READY);
    return;
  }

  /**
   * Update the last view and view count
   */
  async countView() {
    this._model.lastView = new Date();
    this._model.pageView = (this._model.pageView || 0) + 1;
    await AnonymizedPullRequestModel.updateOne(
      { _id: this._model._id },
      {
        $set: { lastView: this._model.lastView },
        $inc: { pageView: 1 },
      }
    ).exec();
  }

  /**
   * Update the status of the pullRequest
   * @param status the new status
   * @param errorMessage a potential error message to display
   */
  async updateStatus(status: RepositoryStatus, statusMessage?: string) {
    this._model.status = status;
    this._model.statusDate = new Date();
    this._model.statusMessage = statusMessage;
    await AnonymizedPullRequestModel.updateOne(
      { _id: this._model._id },
      {
        $set: {
          status,
          statusDate: this._model.statusDate,
          statusMessage,
        },
      }
    ).exec();
  }

  /**
   * Expire the pullRequest
   */
  async markExpired() {
    const now = new Date();
    if (isConnected) {
      const result = await AnonymizedPullRequestModel.updateOne({ _id: this.model._id,
        status: RepositoryStatus.READY, "options.expirationMode": { $ne: "never" },
        "options.expirationDate": { $lte: now },
      }, { $set: { status: RepositoryStatus.EXPIRING, statusDate: now } }).exec();
      if (!result.matchedCount) {
        const current = await AnonymizedPullRequestModel.findById(this.model._id).exec();
        if (!current) throw new AnonymousError("pull_request_expired", { object: this, httpStatus: 410 });
        this._model = current;
        return;
      }
    }
    this.model.status = RepositoryStatus.EXPIRING;
    this.model.statusDate = now;
  }

  async expire() {
    await expireEmbeddedContent(AnonymizedPullRequestModel, this.model, {
      "pullRequest.comments": [], "pullRequest.body": "", "pullRequest.title": "", "pullRequest.diff": "",
      "pullRequest.baseRepositoryFullName": "", "pullRequest.headRepositoryFullName": "",
      "pullRequest.merged": false, "pullRequest.state": "closed", "pullRequest.draft": false,
    }, { "pullRequest.mergedDate": "" });
  }

  /**
   * Remove the pullRequest
   */
  async remove() {
    await this.updateStatus(RepositoryStatus.REMOVING);
    await this.resetSate();
    await this.updateStatus(RepositoryStatus.REMOVED);
  }

  /**
   * Reset/delete the state of the pullRequest
   */
  async resetSate(status?: RepositoryStatus, statusMessage?: string) {
    if (status) this._model.status = status;
    if (statusMessage) this._model.statusMessage = statusMessage;
    // remove cache
    this._model.pullRequest.comments = [];
    this._model.pullRequest.body = "";
    this._model.pullRequest.title = "";
    this._model.pullRequest.diff = "";
    this._model.pullRequest.baseRepositoryFullName = "";
    this._model.pullRequest.headRepositoryFullName = "";
    this._model.pullRequest.merged = false;
    this._model.pullRequest.mergedDate = undefined;
    this._model.pullRequest.state = "closed";
    this._model.pullRequest.draft = false;
    const set: Record<string, unknown> = {
      "pullRequest.comments": [],
      "pullRequest.body": "",
      "pullRequest.title": "",
      "pullRequest.diff": "",
      "pullRequest.baseRepositoryFullName": "",
      "pullRequest.headRepositoryFullName": "",
      "pullRequest.merged": false,
      "pullRequest.state": "closed",
      "pullRequest.draft": false,
    };
    const unset: Record<string, ""> = { "pullRequest.mergedDate": "" };
    if (status) set.status = status;
    if (statusMessage) set.statusMessage = statusMessage;
    await AnonymizedPullRequestModel.updateOne(
      { _id: this._model._id },
      { $set: set, $unset: unset }
    ).exec();
  }

  /**
   * Returns the conference of the pullRequest
   *
   * @returns conference of the pullRequest
   */
  async conference(): Promise<Conference | null> {
    if (!this._model.conference) {
      return null;
    }
    const conference = await ConferenceModel.findOne({
      conferenceID: this._model.conference,
    });
    if (conference) return new Conference(conference);
    return null;
  }

  content() {
    const output: Record<string, unknown> = {
      anonymizeDate: this._model.anonymizeDate,
      merged: this._model.pullRequest.merged,
      mergedDate: this._model.pullRequest.mergedDate,
      state: this._model.pullRequest.state,
      draft: this._model.pullRequest.draft,
    };
    const anonymizer = new ContentAnonimizer({
      ...this.options,
      repoId: this.pullRequestId,
    });
    if (this.options.title) {
      output.title = anonymizer.anonymize(this._model.pullRequest.title);
    }
    if (this.options.body) {
      output.body = anonymizer.anonymize(this._model.pullRequest.body);
    }
    if (this.options.comments) {
      output.comments = this._model.pullRequest.comments?.map((comment) => {
        const o: Record<string, unknown> = {};
        if (this.options.body) o.body = anonymizer.anonymize(comment.body);
        if (this.options.username)
          o.author = anonymizer.anonymize(comment.author);
        if (this.options.date) {
          o.updatedDate = comment.updatedDate;
          o.creationDate = comment.creationDate;
        }
        return o;
      });
    }
    if (this.options.username && this._model.pullRequest.author) {
      output.author = anonymizer.anonymize(this._model.pullRequest.author);
    }
    // Branch names often carry a username or lab name ("asmith/fix"), so they
    // are part of the origin, like the repository names.
    if (this.options.origin) {
      if (this._model.pullRequest.baseRef) output.baseRef = anonymizer.anonymize(this._model.pullRequest.baseRef);
      if (this._model.pullRequest.headRef) output.headRef = anonymizer.anonymize(this._model.pullRequest.headRef);
    }
    if (this.options.diff) {
      output.diff = anonymizer.anonymize(this._model.pullRequest.diff);
      // Pull requests downloaded before commits were stored have none.
      if (this._model.pullRequest.commits?.length) {
        // No SHAs: a commit hash identifies the source repository.
        output.commits = this._model.pullRequest.commits.map((commit) => {
          const o: Record<string, unknown> = {
            message: anonymizer.anonymize(commitMessage(commit.message || "", { origin: !!this.options.origin })),
          };
          if (this.options.username) o.author = anonymizer.anonymize(commit.author || "");
          if (this.options.date) o.date = commit.date;
          return o;
        });
      }
    }
    if (this.options.comments && this._model.pullRequest.reviewComments?.length) {
      output.reviewComments = reviewThreads(this._model.pullRequest.reviewComments).map((thread) => ({
        path: anonymizer.anonymize(thread.path),
        line: thread.line,
        side: thread.side,
        comments: thread.comments.map((comment) => {
          const o: Record<string, unknown> = {};
          if (this.options.body) o.body = anonymizer.anonymize(comment.body);
          if (this.options.username) o.author = anonymizer.anonymize(comment.author);
          if (this.options.date) {
            o.updatedDate = comment.updatedDate;
            o.creationDate = comment.creationDate;
          }
          return o;
        }),
      }));
    }
    if (this.options.origin) {
      output.baseRepositoryFullName =
        this._model.pullRequest.baseRepositoryFullName;
    }
    if (this.options.date) {
      output.updatedDate = this.model.pullRequest.updatedDate;
      output.creationDate = this.model.pullRequest.creationDate;
    }
    return output;
  }

  /***** Getters ********/

  get pullRequestId() {
    return this._model.pullRequestId;
  }

  get options() {
    return this._model.options;
  }

  get source() {
    return this._model.source;
  }

  get model() {
    return this._model;
  }

  get status() {
    return this._model.status;
  }

  toJSON() {
    return {
      pullRequestId: this._model.pullRequestId,
      options: this._model.options,
      conference: this._model.conference,
      anonymizeDate: this._model.anonymizeDate,
      status: this._model.status,
      state: this.model.pullRequest.state,
      merged: this.model.pullRequest.merged,
      mergedDate: this.model.pullRequest.mergedDate,
      statusMessage: this._model.statusMessage,
      source: {
        pullRequestId: this._model.source.pullRequestId,
        repositoryFullName: this._model.source.repositoryFullName,
      },
      pullRequest: this._model.pullRequest,
      lastView: this._model.lastView,
      pageView: this._model.pageView,
    };
  }
}
