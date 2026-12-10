import { Router } from "express";
import { InvalidLogsRequest, logFacets, logHits, LogsKind, logsRequest, LogsRequest, queryLogs } from "../admin-logs";

// Mounted under the admin router (/api/admin/logs), so authentication and the
// admin check already ran. Answers are never cached.
const router = Router();
const handlers: Record<LogsKind, (request: LogsRequest) => Promise<unknown>> = { query: queryLogs, hits: logHits, facets: logFacets };
for (const kind of Object.keys(handlers) as LogsKind[]) {
  router.get(`/${kind}`, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let request: LogsRequest;
    try { request = logsRequest(req.query as Record<string, unknown>, kind); }
    catch (error) { if (error instanceof InvalidLogsRequest) return res.status(400).json({ error: "invalid_request" }); throw error; }
    return res.json(await handlers[kind](request));
  });
}
export default router;
