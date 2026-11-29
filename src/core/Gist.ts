import { notifyOwnerAccessProblem, withOwnerAccessRecovery } from "./owner-notifications";
import { registerGitHubToken } from "./github-token-context";
import { isConnected } from "../server/database";
import { expireEmbeddedContent } from "./content-expiration";
import { APP_PROVIDER, appUserToken } from "./github-app";
import CredentialModel from "./model/credentials/credentials.model";
import { getCredentialToken } from "./credentials";
import { RepositoryStatus } from "./types";
import User from "./User";
import UserModel from "./model/users/users.model";
import Conference from "./Conference";
import ConferenceModel from "./model/conference/conferences.model";
import AnonymousError from "./AnonymousError";
import { IAnonymizedGistDocument } from "./model/anonymizedGists/anonymizedGists.types";
import AnonymizedGistModel from "./model/anonymizedGists/anonymizedGists.model";
import config from "../config";
import { octokit, ownerGitHubAccessRequired } from "./GitHubUtils";
import { ContentAnonimizer, classifyByName } from "./anonymize-utils";

// Images are the only binary gist files kept: other binaries (PDF, Office,
// archives) carry metadata the text anonymizer cannot reach, so they are
// listed but never stored or served. The whole gist is one MongoDB document
// (16 MB max, base64 adds a third), so images share one budget.
const GIST_IMAGE_LIMIT = 4 * 1024 * 1024;
const GIST_IMAGE_BUDGET = 8 * 1024 * 1024;
const GIST_RAW_ORIGIN = "https://gist.githubusercontent.com/";
const isImageFile = (name: string) => /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i.test(name || "");
import { createLogger } from "./logger";

const logger = createLogger("gist");

type GistPayload = {
  description: string;
  isPublic?: boolean;
  creationDate: Date;
  updatedDate: Date;
  ownerLogin?: string;
  files: {
    filename: string;
    content: string;
    language?: string;
    size: number;
    type?: string;
    encoding?: "base64";
    tooLarge?: boolean;
  }[];
  comments: {
    body: string;
    creationDate: Date;
    updatedDate: Date;
    author: string;
  }[];
};

export default class Gist {
  private _model: IAnonymizedGistDocument;
  private _gistPayload?: GistPayload;
  owner: User;

  constructor(data: IAnonymizedGistDocument) {
    this._model = data;
    this.owner = new User(new UserModel({ _id: data.owner }));
    this.owner.model.isNew = false;
  }

  private async getAccess() {
    if (config.GITHUB_APP_ENABLED && await CredentialModel.exists({ ownerId: this.owner.id, provider: APP_PROVIDER })) {
      const ownerId = this.owner.id;
      const token = await appUserToken(ownerId);
      registerGitHubToken(token, { quotaKey: `app-user:${ownerId}`, renew: () => appUserToken(ownerId) });
      return { token, connection: "github-app" };
    }
    const token = await getCredentialToken(this.owner.id, "github", { collection: "anonymizedgists", id: this._model._id });
    if (!token) throw ownerGitHubAccessRequired();
    return { token, connection: "oauth" };
  }

  async getToken() {
    return (await this.getAccess()).token;
  }

  async download() {
    try { await withOwnerAccessRecovery(this.owner.id,
      { kind: "gist", id: String(this.model._id) }, () => this.downloadWithAccess(),
      { "source.gistId": this.model.source.gistId }); }
    catch (error) {
      void notifyOwnerAccessProblem(this.owner.id, error, { kind: "gist", id: String(this.model._id) });
      throw error;
    }
  }

  private async downloadWithAccess() {
    const access = await this.getAccess();
    try {
      await this.downloadContent(access.token);
    } catch (error) {
      // A stored credential can exist but have been revoked on GitHub.
      // Ask the user to reconnect the provider that rejected the credential.
      if ((error as { status?: number })?.status === 401) {
        throw new AnonymousError(access.connection === "github-app" ? "github_app_reconnect_required" : "github_oauth_required",
          { httpStatus: 403, cause: error as Error });
      }
      throw error;
    }
  }

  private async downloadContent(token: string) {
    logger.info("downloading gist", { gistId: this._model.source.gistId });
    const oct = octokit(token);

    const gist_id = this._model.source.gistId;

    const [gistInfo, comments] = await Promise.all([
      oct.rest.gists.get({ gist_id }),
      oct.paginate("GET /gists/{gist_id}/comments", {
        gist_id,
        per_page: 100,
      }),
    ]);

    let imageBudget = GIST_IMAGE_BUDGET;
    const files = await Promise.all(Object.values(gistInfo.data.files || {})
      .filter((f): f is NonNullable<typeof f> => !!f)
      .map(async (f) => {
        // Binary files cannot be anonymized as text, and UTF-8 decoding
        // corrupts them: images keep their bytes as base64, others none.
        if (f.filename && classifyByName(f.filename) === false) {
          const size = f.size || 0;
          const meta = { filename: f.filename, language: f.language || undefined, size, type: f.type || undefined, encoding: "base64" as const, content: "" };
          if (!isImageFile(f.filename)) return meta;
          // Reserve before the await so concurrent downloads share the budget.
          if (size > GIST_IMAGE_LIMIT || size > imageBudget) return { ...meta, tooLarge: true };
          imageBudget -= size;
          if (!f.raw_url?.startsWith(GIST_RAW_ORIGIN)) return meta;
          try {
            const raw = await fetch(f.raw_url, { signal: AbortSignal.timeout(30000) });
            if (!raw.ok) throw new Error(`status ${raw.status}`);
            const bytes = Buffer.from(await raw.arrayBuffer());
            if (bytes.length > GIST_IMAGE_LIMIT) return { ...meta, tooLarge: true };
            return { ...meta, content: bytes.toString("base64") };
          } catch (error) {
            // One unreadable image must not make the whole gist unavailable.
            logger.warn("gist image unavailable", { code: "gist_file_unavailable", errorType: error instanceof Error ? error.name : undefined });
            return meta;
          }
        }
        let content = (f as typeof f & { encoding?: string }).encoding === "base64"
          ? Buffer.from(f.content || "", "base64").toString("utf8")
          : f.content || "";
        if (f.truncated) {
          if (!f.raw_url) throw new Error("Truncated gist file has no raw URL");
          const raw = await oct.request("GET {url}", { url: f.raw_url, request: { parseSuccessResponseBody: false } });
          if (typeof raw.data !== "string") throw new Error("Invalid raw gist response");
          content = raw.data;
        }
        return {
          filename: f.filename || "",
          content,
          language: f.language || undefined,
          size: f.size || 0,
          type: f.type || undefined,
        };
      }));

    const commentsMapped = comments.map((comment) => ({
      body: comment.body || "",
      creationDate: new Date(comment.created_at),
      updatedDate: new Date(comment.updated_at),
      author: comment.user?.login || "",
    }));

    const payload = {
      description: gistInfo.data.description || "",
      isPublic: gistInfo.data.public,
      creationDate: gistInfo.data.created_at
        ? new Date(gistInfo.data.created_at)
        : new Date(),
      updatedDate: gistInfo.data.updated_at
        ? new Date(gistInfo.data.updated_at)
        : new Date(),
      ownerLogin: gistInfo.data.owner?.login,
      files,
      comments: commentsMapped,
    };
    this._gistPayload = payload;
    this._model.set("gist.description", payload.description);
    this._model.set("gist.isPublic", payload.isPublic);
    this._model.set("gist.creationDate", payload.creationDate);
    this._model.set("gist.updatedDate", payload.updatedDate);
    this._model.set("gist.ownerLogin", payload.ownerLogin);
    this._model.set("gist.files", files);
    this._model.set("gist.comments", commentsMapped);
    this._model.markModified("gist");
  }

  /**
   * Check the status of the gist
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
      throw new AnonymousError("gist_expired", {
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
      throw new AnonymousError("gist_not_ready", {
        object: this,
        httpStatus: 425,
      });
    }
  }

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
      await AnonymizedGistModel.updateOne(
        { _id: this._model._id },
        {
          $set: {
            anonymizeDate: this._model.anonymizeDate,
            gist: this._model.gist,
          },
        }
      ).exec();
    }
  }

  async anonymize() {
    if (this.status === RepositoryStatus.READY) return;
    await this.updateStatus(RepositoryStatus.PREPARING);
    await this.updateIfNeeded({ force: true });
    await this.updateStatus(RepositoryStatus.READY);
  }

  async countView() {
    this._model.lastView = new Date();
    this._model.pageView = (this._model.pageView || 0) + 1;
    await AnonymizedGistModel.updateOne(
      { _id: this._model._id },
      {
        $set: { lastView: this._model.lastView },
        $inc: { pageView: 1 },
      }
    ).exec();
  }

  async updateStatus(status: RepositoryStatus, statusMessage?: string) {
    this._model.status = status;
    this._model.statusDate = new Date();
    this._model.statusMessage = statusMessage;
    await AnonymizedGistModel.updateOne(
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

  async markExpired() {
    const now = new Date();
    if (isConnected) {
      const result = await AnonymizedGistModel.updateOne({ _id: this.model._id,
        status: RepositoryStatus.READY, "options.expirationMode": { $ne: "never" },
        "options.expirationDate": { $lte: now },
      }, { $set: { status: RepositoryStatus.EXPIRING, statusDate: now } }).exec();
      if (!result.matchedCount) {
        const current = await AnonymizedGistModel.findById(this.model._id).exec();
        if (!current) throw new AnonymousError("gist_expired", { object: this, httpStatus: 410 });
        this._model = current;
        this._gistPayload = undefined;
        return;
      }
    }
    this.model.status = RepositoryStatus.EXPIRING;
    this.model.statusDate = now;
  }

  async expire() {
    await expireEmbeddedContent(AnonymizedGistModel, this.model, {
      "gist.comments": [], "gist.description": "", "gist.files": [], "gist.ownerLogin": "",
    });
  }

  async remove() {
    await this.updateStatus(RepositoryStatus.REMOVING);
    await this.resetSate();
    await this.updateStatus(RepositoryStatus.REMOVED);
  }

  async resetSate(status?: RepositoryStatus, statusMessage?: string) {
    if (status) this._model.status = status;
    if (statusMessage) this._model.statusMessage = statusMessage;
    this._model.gist.comments = [];
    this._model.gist.description = "";
    this._model.gist.files = [];
    this._model.gist.ownerLogin = "";
    const set: Record<string, unknown> = {
      "gist.comments": [],
      "gist.description": "",
      "gist.files": [],
      "gist.ownerLogin": "",
    };
    if (status) set.status = status;
    if (statusMessage) set.statusMessage = statusMessage;
    await AnonymizedGistModel.updateOne(
      { _id: this._model._id },
      { $set: set }
    ).exec();
  }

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
    const g = this._gistPayload || this._model.gist;
    const output: Record<string, unknown> = {
      anonymizeDate: this._model.anonymizeDate,
      isPublic: g?.isPublic,
    };
    const anonymizer = new ContentAnonimizer({
      ...this.options,
      repoId: this.gistId,
    });
    if (this.options.title) {
      output.description = anonymizer.anonymize(g?.description || "");
    }
    if (this.options.username) {
      output.ownerLogin = anonymizer.anonymize(g?.ownerLogin || "");
    }
    if (this.options.content) {
      output.files = (g?.files || []).map((f) => {
        if (f.encoding !== "base64") return {
          filename: anonymizer.anonymize(f.filename),
          content: anonymizer.anonymize(f.content),
          language: f.language,
          size: f.size,
          type: f.type,
        };
        // Images follow "Display images" as in repositories (off unless set);
        // other binaries are never served, even if stored by an older version.
        const image = isImageFile(f.filename);
        const hidden = image && !this.options.image;
        return {
          filename: anonymizer.anonymize(f.filename),
          content: f.tooLarge || hidden || !image || !f.content ? undefined : f.content,
          language: f.language,
          size: f.size,
          type: f.type,
          encoding: "base64",
          tooLarge: f.tooLarge || undefined,
          hidden: hidden || undefined,
        };
      });
    }
    if (this.options.comments) {
      output.comments = g?.comments?.map((comment) => {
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
    if (this.options.origin) {
      output.sourceGistId = this._model.source.gistId;
    }
    if (this.options.date) {
      output.updatedDate = g?.updatedDate;
      output.creationDate = g?.creationDate;
    }
    return output;
  }

  /***** Getters ********/

  get gistId() {
    return this._model.gistId;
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
    const m = this._model;
    const g = this._gistPayload || m.gist;
    // Build the gist payload by hand instead of returning the Mongoose
    // sub-doc directly. The /api/gist/source endpoint returns this for an
    // unsaved model right after download(), and the sub-doc's nested array
    // (files) doesn't always survive res.json on a freshly assigned doc.
    return {
      gistId: m.gistId,
      options: m.options,
      conference: m.conference,
      anonymizeDate: m.anonymizeDate,
      status: m.status,
      isPublic: g?.isPublic,
      statusMessage: m.statusMessage,
      source: { gistId: m.source.gistId },
      gist: g
        ? {
            description: g.description,
            isPublic: g.isPublic,
            creationDate: g.creationDate,
            updatedDate: g.updatedDate,
            ownerLogin: g.ownerLogin,
            files: (g.files || []).map((f) => ({
              filename: f.filename,
              content: f.content,
              language: f.language,
              size: f.size,
              type: f.type,
              encoding: f.encoding,
              tooLarge: f.tooLarge,
            })),
            comments: (g.comments || []).map((c) => ({
              body: c.body,
              creationDate: c.creationDate,
              updatedDate: c.updatedDate,
              author: c.author,
            })),
          }
        : undefined,
      lastView: m.lastView,
      pageView: m.pageView,
    };
  }
}
