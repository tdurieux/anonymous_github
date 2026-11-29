const { strict: assert } = require("node:assert");
const http = require("node:http");
const { setTimeout } = require("node:timers");
const express = require("express");
const session = require("express-session");
require("ts-node/register/transpile-only");
const config = require("../src/config").default;
const File = require("../src/core/AnonymizedFile").default;
const { AnonymizeTransformer } = require("../src/core/anonymize-utils");
const got = require("got");

// connect-redis implements touch(), so every request that carries a session
// cookie goes through express-session's split write: all but the last body
// byte is written at once and the last byte follows the asynchronous touch.
class TouchingStore extends session.MemoryStore {
  touch(sid, sess, callback) {
    setTimeout(() => super.touch(sid, sess, callback), 20);
  }
}

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1", () => resolve(server));
});
const close = (server) => new Promise((resolve) => server.close(resolve));

describe("streamer error responses with a session cookie", function () {
  this.timeout(10000);
  let old, streamer, api, base;
  beforeEach(async () => {
    old = { ...config };
    streamer = await listen((req, res) => {
      req.resume();
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "repo_not_found" }));
    });
    Object.assign(config, {
      STREAMER_ENTRYPOINT: `http://127.0.0.1:${streamer.address().port}/`,
      SHARED_CACHE_ENABLED: false,
    });
    const app = express();
    app.use(session({ secret: "test", store: new TouchingStore(), resave: false,
      saveUninitialized: false, rolling: true }));
    app.get("/login", (req, res) => { req.session.visited = true; res.end("ok"); });
    app.get("/file", async (_req, res) => {
      const file = new File({ repository: {
        repoId: "anon", owner: { id: "507f1f77bcf86cd799439011" }, options: { terms: [] },
        model: { _id: "507f1f77bcf86cd799439012", source: { repositoryName: "owner/gone" } },
        getToken: async () => "token",
        generateAnonymizeTransformer: (filePath) => new AnonymizeTransformer({ terms: [], filePath }),
      }, anonymizedPath: "README.md" });
      file._file = { name: "README.md", path: "", sha: "sha", size: 10 };
      await file.send(res);
    });
    api = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base = `http://127.0.0.1:${api.address().port}`;
  });
  afterEach(async () => {
    await close(api);
    await close(streamer);
    Object.assign(config, old);
  });

  it("delivers the whole 404 body instead of cutting the connection", async () => {
    const login = await got(`${base}/login`, { retry: 0 });
    const cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
    const response = await got(`${base}/file`, { headers: { cookie }, throwHttpErrors: false, retry: 0 });
    assert.equal(response.statusCode, 404);
    assert.equal(response.body, JSON.stringify({ error: "repo_not_found" }));
  });
});
