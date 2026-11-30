import * as express from "express";
import { isPreservedPath, normalizePreserveFiles } from "../../core/preserve-files";
import { isSafeSourcePath } from "../../core/source-file-list";
import { anonymizePreview } from "../../core/preview-anonymizer";
import { setLogContext, validProjectId } from "../../core/log-context";
import { createLogger } from "../../core/logger";
import AnonymousError from "../../core/AnonymousError";

const logger = createLogger("preview");
import { handleError } from "./route-utils";
import { ensureAuthenticated } from "./connection";

const router = express.Router();
router.use(ensureAuthenticated);

// Anonymize one or more snippets of content with the same logic the backend
// uses on real anonymized files. The form's preview was running a duplicate
// of ContentAnonimizer in the browser, which drifted from the backend (missed
// fixes for word boundaries, accent matching, custom replacements, etc.).
// Routing the preview through this endpoint keeps the two in lockstep.
//
// Accepts either { content: string } (single) or { contents: string[] }
// (batch) so the PR preview can scrub many fields in one round trip.
router.post("/", async (req: express.Request, res: express.Response) => {
  try {
    const body: {
      content?: unknown;
      contents?: unknown;
      options?: {
        terms?: string[];
        filePath?: string;
        preserveFiles?: string[];
        image?: boolean;
        link?: boolean;
        repoName?: string;
        branchName?: string;
        repoId?: string;
      };
    } = req.body || {};

    let inputs: string[];
    let single = false;
    if (typeof body.content === "string") {
      inputs = [body.content];
      single = true;
    } else if (
      Array.isArray(body.contents) &&
      body.contents.every((c) => typeof c === "string")
    ) {
      inputs = body.contents as string[];
    } else {
      return res.status(400).json({ error: "missing_content" });
    }

    const opt = body.options || {};
    const preserveFiles = normalizePreserveFiles(opt.preserveFiles);
    if (!preserveFiles) return res.status(400).json({ error: "invalid_preserve_files_format" });
    if (opt.filePath !== undefined && (typeof opt.filePath !== "string" || !isSafeSourcePath(opt.filePath))) {
      return res.status(400).json({ error: "invalid_path" });
    }
    // Identical to Anonymize: preserving a file disables term replacement only.
    // Image/link options and self-link rewriting still apply.
    const terms = isPreservedPath(opt.filePath, preserveFiles) ? [] : opt.terms;
    res.set("Cache-Control", "private, no-store");
    // Trace the preview to its project: the form sends the anonymized ID it
    // will create or update, and the size of what it asked to anonymize.
    if (typeof opt.repoId === "string" && validProjectId(opt.repoId)) setLogContext({ repoId: opt.repoId });
    const trace = { inputBytes: inputs.reduce((sum, value) => sum + Buffer.byteLength(value), 0),
      termCount: Array.isArray(terms) ? terms.length : 0, startedAt: Date.now() };
    // The client gives up on a preview it no longer shows; stop its worker.
    const aborted = new AbortController();
    res.once("close", () => { if (!res.writableFinished) aborted.abort(); });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const owner = String((req.user as any)?.user?._id || req.ip);
    // Slow or failed previews record what was asked, so a stalled form can be
    // traced to its project and to the size of its input and term list.
    const traceSlow = (code?: string) => {
      const ms = Date.now() - trace.startedAt;
      if (code === "preview_superseded") return;
      if (code || ms >= 500) logger.info("anonymization preview", { inputBytes: trace.inputBytes, termCount: trace.termCount, ms, code });
    };
    let outputs: string[];
    try {
      outputs = await anonymizePreview(owner, inputs, {
        terms: Array.isArray(terms) ? terms : [],
        image: opt.image,
        link: opt.link,
        repoName: opt.repoName,
        branchName: opt.branchName,
        repoId: opt.repoId,
      }, aborted.signal);
    } catch (error) {
      traceSlow(error instanceof AnonymousError ? error.message : "anonymization_worker_failed");
      throw error;
    }
    traceSlow();

    if (single) {
      return res.json({ content: outputs[0] });
    }
    res.json({ contents: outputs });
  } catch (error) {
    handleError(error, res, req);
  }
});

export default router;
