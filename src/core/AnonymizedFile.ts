import { recordResponseFailure } from "./request-evidence";
import { rejectStreamerRedirects } from "./streamer-response";
import { isResponseCancellation } from "./response-cancellation";
import { canReadCachedRepository } from "./cached-repository-access";
import { probeStreamerCache } from "./streamer-cache-probe";
import { notifyOwnerAccessProblem } from "./owner-notifications";
import { sendSharedContent } from "./cached-response";
import { streamResponse } from "./response-stream";
import { join, basename, dirname, posix } from "path";
import { Response } from "express";
import { Readable } from "stream";
import { lookup } from "mime-types";
import got from "got";

import Repository from "./Repository";
import { RepositoryStatus } from "./types";
import config from "../config";
import {
  anonymizePath,
  anonymizePathCompiled,
  compileTerms,
  hasCustomTermReplacement,
  isTextFile,
} from "./anonymize-utils";
import AnonymousError from "./AnonymousError";
import { handleError } from "../server/routes/route-utils";
import FileModel from "./model/files/files.model";
import { IFile } from "./model/files/files.types";
import { FilterQuery } from "mongoose";
import { createLogger, serializeError } from "./logger";
import { githubTokenForStreamer } from "./github-token-context";
import { requestHeaders, startStage } from "./request-monitoring";

const logger = createLogger("anonymized-file");

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultMaskCandidateRegex(value: string): RegExp {
  const mask = new RegExp(
    `${escapeRegex(config.ANONYMIZATION_MASK)}(?:-[0-9]+)?`,
    "g"
  );
  let source = "^";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = mask.exec(value)) !== null) {
    source += escapeRegex(value.slice(lastIndex, match.index));
    source += "[^/]+";
    lastIndex = match.index + match[0].length;
  }
  source += escapeRegex(value.slice(lastIndex)) + "$";
  return new RegExp(source);
}

// Map a streamer error response to an AnonymousError that preserves the
// upstream status and error code instead of collapsing every failure into a
// generic 404. Without this, a corrupt cache, a 5xx from the streamer, an
// LFS pointer issue, and a missing file all surface to the user as the
// same `file_not_found` — which makes incidents impossible to triage.
// The request's handleError logs the result once. When the streamer answered,
// it already logged its side under the same requestId.
function streamerErrorToAnonymous(
  err: Error & { response?: { statusCode?: number; body?: unknown } }
): { error: AnonymousError; upstreamStatus?: number; upstreamBody?: string } {
  const upstreamStatus = err?.response?.statusCode;
  let errCode = "file_not_found";
  let httpStatus = 404;
  let upstreamBody: string | undefined;
  let streamerCode = false;

  if (err?.response?.body != null) {
    try {
      upstreamBody =
        typeof err.response.body === "string"
          ? err.response.body
          : Buffer.isBuffer(err.response.body)
          ? err.response.body.toString("utf8")
          : JSON.stringify(err.response.body);
    } catch {
      // ignore body decode failures
    }
    if (upstreamBody) {
      try {
        const parsed = JSON.parse(upstreamBody);
        if (parsed && typeof parsed.error === "string") {
          errCode = parsed.error;
          streamerCode = true;
        }
      } catch {
        // body wasn't JSON — keep the default code
      }
    }
  }
  if (typeof upstreamStatus === "number") {
    // Pass through 4xx (client-meaningful: 404 file_not_found, 413
    // file_too_big, 403 file_not_accessible). Collapse 5xx into 502 so
    // browsers don't cache an upstream-fault as a missing-file 404.
    httpStatus = upstreamStatus >= 500 ? 502 : upstreamStatus;
    if (upstreamStatus >= 500 && errCode === "file_not_found") {
      errCode = "streamer_upstream_error";
    } else if (!streamerCode) {
      // The streamer's handleError always sends a code. An uncoded 4xx came
      // from something in front of it (body-size limit, ingress, wrong
      // entrypoint), which is a fault, not a missing file.
      errCode = "streamer_unexpected_response";
      httpStatus = 502;
    }
  } else if (errCode === "file_not_found") {
    // No HTTP response at all (connection refused, timeout, DNS) — that's
    // a streamer fault, not a missing file.
    errCode = "streamer_unreachable";
    httpStatus = 502;
  }

  const error = new AnonymousError(errCode, {
    httpStatus,
    cause: err,
  });
  error.upstreamStatus = upstreamStatus;
  // A coded body comes from the streamer's handleError, which logged it.
  error.upstreamLogged = streamerCode && typeof upstreamStatus === "number";
  return { error, upstreamStatus, upstreamBody };
}

/**
 * Represent a file in a anonymized repository
 */
export default class AnonymizedFile {
  repository: Repository;
  anonymizedPath: string;

  private _file?: IFile | null;

  constructor(data: { repository: Repository; anonymizedPath: string }) {
    this.repository = data.repository;
    if (!this.repository.options.terms)
      throw new AnonymousError("terms_not_specified", {
        object: this,
        httpStatus: 400,
      });
    this.anonymizedPath = data.anonymizedPath;
  }

  async sha() {
    if (this._file) return this._file.sha?.replace(/"/g, "");
    this._file = await this.getFileInfo();
    return this._file.sha?.replace(/"/g, "");
  }

  async size(): Promise<number | undefined> {
    if (this._file) return this._file.size;
    this._file = await this.getFileInfo();
    return this._file.size;
  }

  private visibleFile(file: IFile): IFile {
    if (this.repository.model?.source?.type !== "Zip" && file.name === ".gitmodules") {
      throw new AnonymousError("file_not_found", { httpStatus: 404 });
    }
    return file;
  }

  async getFileInfo(): Promise<IFile> {
    if (this.repository.model?.source?.type !== "Zip" && basename(this.anonymizedPath) === ".gitmodules") {
      throw new AnonymousError("file_not_found", { httpStatus: 404 });
    }
    if (this._file) return this.visibleFile(this._file);
    let fileDir = dirname(this.anonymizedPath);
    if (fileDir == ".") fileDir = "";
    if (fileDir.endsWith("/")) fileDir = fileDir.slice(0, -1);
    const filename = basename(this.anonymizedPath);

    if (this.anonymizedPath == "") {
      return {
        name: "",
        path: "",
        repoId: this.repository.repoId,
      };
    }

    // Always try the path verbatim first. Most paths contain no configured
    // term, even when the repository uses custom replacements.
    const exactQuery: FilterQuery<IFile> = {
      repoId: this.repository.repoId,
      path: fileDir,
      treeGeneration: this.repository.model?.treeGeneration || { $exists: false },
    };
    if (filename != "") exactQuery.name = filename;
    const exact = await FileModel.findOne(exactQuery);
    if (exact) {
      if (exact.metadataPending) await this.repository.completeRecoveredFileMetadata(exact);
      this._file = exact;
      return this.visibleFile(exact);
    }

    const terms = this.repository.options.terms || [];
    const usesDefaultMask = this.anonymizedPath.includes(
      config.ANONYMIZATION_MASK
    );
    const usesCustomReplacement = hasCustomTermReplacement(terms);
    if (!usesDefaultMask && !usesCustomReplacement) {
      // The stored tree can be incomplete: GitHub truncates tree listings of
      // very large repositories, and folders recorded in `truncatedFolders`
      // have entries that never made it into the database. Ask GitHub
      // directly for the path before concluding the file does not exist
      // (#738). Without an anonymization mask the anonymized path is the
      // original path, so it can be looked up as-is.
      const recovered = await this.recoverTruncatedFile(fileDir);
      if (recovered) {
        this._file = recovered;
        return recovered;
      }
      throw new AnonymousError("file_not_found", {
        object: this,
        httpStatus: 404,
      });
    }

    // Custom replacements do not carry a marker that can be reversed into a
    // narrow Mongo query. Fetch the repository's paths and verify them by
    // re-applying anonymization. Default XXXX-N masks retain the optimized,
    // anchored query.
    const compiled = compileTerms(terms);
    if (typeof this.repository.findAnonymizedPath === "function") {
      const indexed = await this.repository.findAnonymizedPath(this.anonymizedPath);
      if (indexed) { this._file = indexed; return this.visibleFile(indexed); }
      if (indexed === null) {
        if (anonymizePathCompiled(this.anonymizedPath, compiled) === this.anonymizedPath) {
          const recovered = await this.recoverTruncatedFile(fileDir);
          if (recovered) { this._file = recovered; return recovered; }
        }
        throw new AnonymousError("file_not_found", { httpStatus: 404, object: this });
      }
    }
    const candidates = usesCustomReplacement
      ? await FileModel.find({ repoId: this.repository.repoId }).exec()
      : await FileModel.find({
          repoId: this.repository.repoId,
          path: defaultMaskCandidateRegex(fileDir),
          name: defaultMaskCandidateRegex(filename),
        }).exec();

    for (const candidate of candidates) {
      const candidatePath = join(candidate.path, candidate.name);
      if (
        anonymizePathCompiled(candidatePath, compiled) == this.anonymizedPath
      ) {
        if (candidate.metadataPending) await this.repository.completeRecoveredFileMetadata(candidate);
        this._file = candidate;
        return this.visibleFile(candidate);
      }
    }

    // If applying the configured terms does not alter the requested path, it
    // may simply be absent from a truncated tree and can be recovered as-is.
    if (anonymizePath(this.anonymizedPath, terms) === this.anonymizedPath) {
      const recovered = await this.recoverTruncatedFile(fileDir);
      if (recovered) {
        this._file = recovered;
        return recovered;
      }
    }
    throw new AnonymousError("file_not_found", {
      object: this,
      httpStatus: 404,
    });
  }

  // On-demand recovery for files missing from the database because the
  // GitHub tree listing was truncated. Only paths under a recorded
  // truncated folder qualify — everything else is a genuine miss.
  private async recoverTruncatedFile(fileDir: string): Promise<IFile | null> {
    const truncated = this.repository.model.truncatedFolders || [];
    const isAffected = truncated.some(
      (folder) =>
        folder === "" || fileDir === folder || fileDir.startsWith(folder + "/")
    );
    if (!isAffected) return null;
    if (this.repository.model.billingManaged) throw new AnonymousError("repository_tree_incomplete", { httpStatus: 409 });
    const source = this.repository.source as {
      fetchFileInfoFromPath?: (filePath: string) => Promise<IFile | null>;
    };
    if (typeof source.fetchFileInfoFromPath !== "function") return null;
    const recovered = await source.fetchFileInfoFromPath(this.anonymizedPath).catch(error => {
      void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) });
      throw error;
    });
    if (!recovered) return null;
    recovered.repoId = this.repository.repoId;
    recovered.treeGeneration = this.repository.model.treeGeneration;
    logger.info("recovered file from truncated tree", {
      repoId: this.repository.repoId,
      path: this.anonymizedPath,
    });
    let cached;
    try {
      // Cache it so the next request is served from the database.
      cached = await FileModel.create({ ...recovered, metadataPending: true });
    } catch (error) {
      logger.warn(
        "failed to cache recovered file",
        serializeError(error as Error)
      );
    }
    // Once persisted, invalidation is required. Keep the pending marker on
    // failure so both a subsequent lookup and maintenance retry the work.
    if (cached) await this.repository.completeRecoveredFileMetadata(cached);
    return recovered;
  }

  /**
   * De-anonymize the path
   *
   * @returns the origin relative path of the file
   */
  /**
   * A git symbolic link is stored as a small file holding its target path.
   * Serve the file it points to when that target is inside the repository,
   * so a linked notebook renders instead of showing the link's path.
   */
  async followSymlink(maxHops = 5): Promise<AnonymizedFile> {
    const file = this._file ? this.visibleFile(this._file) : await this.getFileInfo();
    if (!file.symlink) return this;
    if (maxHops <= 0) throw new AnonymousError("symlink_loop", { httpStatus: 422, object: this });
    if (file.size != null && file.size > 4096) throw new AnonymousError("symlink_not_supported", { httpStatus: 422, object: this });
    let target = "";
    for await (const chunk of await this.content()) {
      target += chunk.toString();
      if (target.length > 4096) throw new AnonymousError("symlink_not_supported", { httpStatus: 422, object: this });
    }
    // The target is untrusted repository content. It is only ever used to
    // look up a file record of this repository's tree, never as a storage or
    // filesystem path: what is served is that record's own path. Anything
    // that is not a plain relative path inside the repository is refused.
    if (!target || target.includes("\0") || target.includes("\\") || /^[a-zA-Z]:/.test(target) ||
        posix.isAbsolute(target)) {
      throw new AnonymousError("symlink_outside_repository", { httpStatus: 404, object: this });
    }
    const resolved = posix.normalize(posix.join(file.path || "", target));
    if (resolved === "." || resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/") ||
        resolved.split("/").some(part => part === "" || part === "." || part === "..")) {
      throw new AnonymousError("symlink_outside_repository", { httpStatus: 404, object: this });
    }
    const parent = posix.dirname(resolved);
    const linked = await FileModel.findOne({
      repoId: this.repository.repoId,
      treeGeneration: this.repository.model?.treeGeneration || { $exists: false },
      path: parent === "." ? "" : parent,
      name: posix.basename(resolved),
    });
    // Links to folders, submodules and missing targets have nothing to serve.
    if (!linked || linked.size == null || linked.submodule) throw new AnonymousError("file_not_found", { httpStatus: 404, object: this });
    const next = new AnonymizedFile({
      repository: this.repository,
      anonymizedPath: anonymizePathCompiled(resolved, compileTerms(this.repository.options.terms || [])),
    });
    next._file = this.visibleFile(linked);
    return next.followSymlink(maxHops - 1);
  }

  async originalPath(): Promise<string> {
    if (this.anonymizedPath == null) {
      throw new AnonymousError("path_not_specified", {
        object: this,
        httpStatus: 400,
      });
    }
    if (!this._file) {
      this._file = await this.getFileInfo();
    }
    this.visibleFile(this._file);
    return join(this._file.path, this._file.name);
  }
  extension() {
    const filename = basename(this._file?.name || this.anonymizedPath);
    const extensions = filename.split(".").reverse();
    return extensions[0].toLowerCase();
  }
  isImage() {
    const extension = this.extension();
    return [
      "png",
      "jpg",
      "jpeg",
      "gif",
      "svg",
      "ico",
      "bmp",
      "tiff",
      "tif",
      "webp",
      "avif",
      "heif",
      "heic",
    ].includes(extension);
  }

  isFileSupported() {
    const extension = this.extension();
    if (!this.repository.options.pdf && extension == "pdf") {
      return false;
    }
    if (!this.repository.options.image && this.isImage()) {
      return false;
    }
    return true;
  }

  /** Tree entries have no size; zero-byte files are still valid files. */
  async assertContentFile(): Promise<void> {
    const file = await this.getFileInfo();
    if (file.size == null || file.submodule) {
      throw new AnonymousError("folder_not_supported", { httpStatus: 404 });
    }
  }

  async content(): Promise<Readable> {
    await this.assertContentFile();
    if (this.anonymizedPath.includes(config.ANONYMIZATION_MASK)) {
      await this.originalPath();
    }
    if (this._file?.size && this._file?.size > config.MAX_FILE_SIZE) {
      throw new AnonymousError("file_too_big", {
        object: this,
        httpStatus: 413,
      });
    }
    const content = await this.repository.source?.getFileContent(this).catch(error => {
      void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) });
      throw error;
    });
    content.on("error", error => { void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) }); });
    const cacheWasReset = this.repository.model.isReseted;
    if (cacheWasReset) {
      await this.repository.markCachePresent();
    }
    if (cacheWasReset || this.repository.status != RepositoryStatus.READY) {
      await this.repository.updateStatus(RepositoryStatus.READY);
    }
    return content;
  }

  async anonymizedContent() {
    await this.assertContentFile();
    const anonymizer = this.repository.generateAnonymizeTransformer(
      await this.originalPath()
    );
    if (!config.STREAMER_ENTRYPOINT) {
      // collect the content locally
      const content = await this.content();
      content.on("error", (err) => anonymizer.destroy(err));
      return content.pipe(anonymizer);
    }

    // use the streamer service
    const content = rejectStreamerRedirects(got.stream(join(config.STREAMER_ENTRYPOINT, "api"), {
      followRedirect: false,
      method: "POST",
      headers: requestHeaders(),
      json: {
        token: await githubTokenForStreamer(await this.repository.getToken(), this.repository.model.source.repositoryName),
        repoFullName: this.repository.model.source.repositoryName,
        commit: this.repository.model.source.commit,
        cacheGeneration: `${this.repository.model.treeGeneration || "legacy"}:${this.repository.model.anonymizeDate?.toISOString() || ""}`,
        cacheRevision: this.repository.model.contentCacheRevision,
        branch: this.repository.model.source.branch,
        repoId: this.repository.repoId,
        filePath: this.filePath,
        upstream: (await this.getFileInfo()).upstream,
        sha: await this.sha(),
        size: await this.size(),
        anonymizerOptions: anonymizer.opt,
      },
    }));
    content.on("error", err => {
      const { error } = streamerErrorToAnonymous(err);
      void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) });
    });
    return content;
  }

  get filePath() {
    if (!this._file) {
      if (this.anonymizedPath.includes(config.ANONYMIZATION_MASK)) {
        throw new AnonymousError("path_not_defined", {
          object: this,
          httpStatus: 400,
        });
      }
      return this.anonymizedPath;
    }

    return join(this._file.path, this._file.name);
  }

  async send(res: Response): Promise<void> {
    await this.assertContentFile();
    const anonymizer = this.repository.generateAnonymizeTransformer(
      await this.originalPath()
    );
    // eslint-disable-next-line no-async-promise-executor
    return new Promise<void>(async (resolve, reject) => {
      try {
        if (config.STREAMER_ENTRYPOINT) {
          // use the streamer service
          const [sha, size] = await Promise.all([this.sha(), this.size()]);
          const payload = {
            sha,
            size,
            upstream: (await this.getFileInfo()).upstream,
            repoFullName: this.repository.model.source.repositoryName,
            commit: this.repository.model.source.commit,
            cacheGeneration: `${this.repository.model.treeGeneration || "legacy"}:${this.repository.model.anonymizeDate?.toISOString() || ""}`,
            cacheRevision: this.repository.model.contentCacheRevision,
            branch: this.repository.model.source.branch,
            repoId: this.repository.repoId,
            filePath: this.filePath,
            anonymizerOptions: anonymizer.opt,
          };
          const url = join(config.STREAMER_ENTRYPOINT, "api");
          const headers = { ...requestHeaders(), "accept-encoding": res.req?.get?.("accept-encoding") || "identity" };
          const headersDone = startStage("streamer_headers");
          const probe = async () => {
            if (!config.SHARED_CACHE_ENABLED || !await canReadCachedRepository(this.repository)) return undefined;
            const cancellation = new AbortController();
            const cancel = () => cancellation.abort();
            res.once("close", cancel);
            if (res.destroyed || res.writableEnded) cancel();
            try { return await probeStreamerCache(url, payload, headers, cancellation.signal); }
            catch (err) {
              if (isResponseCancellation(err, res)) { headersDone(); return undefined; }
              headersDone(true);
              const { error } = streamerErrorToAnonymous(err as Error & {
                response?: { statusCode?: number; body?: unknown };
              });
              void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) });
              error.value = this;
              throw error;
            }
            finally { res.removeListener("close", cancel); }
          };
          const cached = await probe();
          if (cached) {
            try {
              if (!await canReadCachedRepository(this.repository)) throw new AnonymousError("connection_changed", { httpStatus: 409 });
            } catch (error) { cached.stream.destroy(); throw error; }
          }
          if (res.destroyed || res.writableEnded) { cached?.stream.destroy(); headersDone(); resolve(); return; }
          const resStream = cached?.stream || rejectStreamerRedirects(got.stream(url, {
            followRedirect: false,
            method: "POST", headers, decompress: false,
            json: { ...payload, token: await githubTokenForStreamer(await this.repository.getToken(), this.repository.model.source.repositoryName) },
          }));
          // Forward Content-Type from the streamer's upstream response.
          // streamResponse isolates the body from Got's implicit header forwarding.
          // Only approved content headers may reach the public response.
          const forwardHeaders = (upstream: { statusCode?: number; headers: Record<string, string | string[] | undefined> }) => {
            headersDone();
            if (res.headersSent || (upstream.statusCode !== undefined && upstream.statusCode !== 200)) return;
            for (const header of ["content-encoding", "content-length", "vary", "accept-ranges"]) {
              const value = upstream.headers[header];
              if (typeof value === "string") res.setHeader(header, value);
            }
            const ct = upstream.headers["content-type"];
            if (typeof ct === "string") {
              res.contentType(ct);
            } else {
              const fallback = lookup(this.anonymizedPath);
              if (fallback) res.contentType(fallback);
              else if (isTextFile(this.anonymizedPath)) res.contentType("text/plain");
            }
          };
          if (cached) forwardHeaders(cached.response);
          else resStream.on("response", forwardHeaders);
          resStream.once("error", () => headersDone(true));
          resStream.once("close", () => headersDone());
          await streamResponse(resStream, res, (err: Error) => {
              if (isResponseCancellation(err, res)) return;
              const { error } = streamerErrorToAnonymous(
                err as Error & {
                  response?: { statusCode?: number; body?: unknown };
                }
              );
              void notifyOwnerAccessProblem(this.repository.owner.id, error, { kind: "repository", id: String(this.repository.model._id) });
              error.value = this;
              // Only a response that was already streaming body bytes must be
              // cut. handleError's own reply can be mid-write: express-session
              // holds back its last byte until the session store touch ends.
              const streaming = res.headersSent;
              handleError(error, res);
              if (streaming && !res.writableEnded) res.destroy();
          });
          resolve();
          return;
        }

        const mime = lookup(this.anonymizedPath);
        if (mime && this.extension() != "ts") {
          res.contentType(mime);
        } else if (isTextFile(this.anonymizedPath)) {
          res.contentType("text/plain");
        }
        // For text files we anonymize on the fly and the output length can
        // differ from the upstream, so byte ranges aren't meaningful — keep
        // Accept-Ranges: none. For binary files (images, video, archives)
        // the transformer is a passthrough, so omitting the explicit "none"
        // lets <video>/<audio> elements use the standard fallback to a full
        // download instead of refusing to play (#538).
        const isTextEntry = isTextFile(this.anonymizedPath) === true;
        if (isTextEntry) {
          res.header("Accept-Ranges", "none");
        }
        anonymizer.once("transform", (data) => {
          if (!mime && data.isText) {
            res.contentType("text/plain");
          }
        });
        const content = await this.content();
        if (res.destroyed || res.writableEnded) { content.destroy(); anonymizer.destroy(); resolve(); return; }
        if (await sendSharedContent(content, res, anonymizer.opt)) { anonymizer.destroy(); resolve(); return; }
        function handleStreamError(error: Error) {
          if (!content.closed && !content.destroyed) {
            content.destroy();
          }
          reject(error);
        }
        content
          .on("error", error => { if (!res.destroyed) recordResponseFailure(res, "unknown", "local_abort"); handleStreamError(error); })
          .pipe(anonymizer)
          .on("error", error => { if (!res.destroyed) recordResponseFailure(res, "api", "local_abort"); handleStreamError(error); })
          .pipe(res)
          .on("error", handleStreamError)
          .on("finish", () => {
            // resolve on body fully written rather than waiting for the
            // socket to close — keep-alive can hold the socket open long
            // after the response is delivered, delaying post-send work.
            if (!content.closed && !content.destroyed) {
              content.destroy();
            }
            resolve();
          })
          .on("close", () => {
            if (!content.closed && !content.destroyed) {
              content.destroy();
            }
            anonymizer.destroy();
            resolve();
          });
      } catch (error) {
        reject(error);
      }
    });
  }
}
