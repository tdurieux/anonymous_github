const { expect } = require("chai");
const { URL } = require("node:url");
const { createHmac, generateKeyPairSync, createVerify } = require("crypto");
const process = require("process");
const { setTimeout } = require("timers");
const express = require("express");
const mongoose = require("mongoose");
require("ts-node/register/transpile-only");
const config = require("../src/config").default;
const app = require("../src/core/github-app");
const { createTokenCipher } = require("../src/core/credential-crypto");
const { githubAppRouter, githubAppWebhook, validWebhookSignature, safeReturnTo, consumeFlow } = require("../src/server/routes/github-app");
const Credentials = require("../src/core/model/credentials/credentials.model").default;
const Users = require("../src/core/model/users/users.model").default;
const Installations = require("../src/core/model/github-installation").default;
const { getCredentialToken, setCredential } = require("../src/core/credentials");
const { verifyCredentials } = require("../src/core/migrate-credentials");
const { registerGitHubToken, githubQuotaKey, githubTokenContext } = require("../src/core/github-token-context");
const keys = JSON.stringify({ test: Buffer.alloc(32, 9).toString("base64") });
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });

async function rejects(promise, message) {
  try { await promise; } catch (error) { expect(error.message).to.equal(message); return; }
  throw new Error(`Expected rejection: ${message}`);
}

describe("GitHub App protocol boundaries", () => {
  it("uses a different authenticated purpose for refresh ciphertext", () => {
    const cipher = createTokenCipher(keys, "test");
    const access = cipher.encrypt("access", "owner", app.APP_PROVIDER);
    const refresh = cipher.encrypt("refresh", "owner", app.APP_PROVIDER, "encryptedRefreshToken");
    expect(cipher.decrypt(refresh, "owner", app.APP_PROVIDER, "encryptedRefreshToken")).to.equal("refresh");
    expect(() => cipher.decrypt(access, "owner", app.APP_PROVIDER, "encryptedRefreshToken")).to.throw();
    expect(() => cipher.decrypt(refresh, "owner", app.APP_PROVIDER)).to.throw();
  });
  it("validates raw webhook bytes and rejects malformed signatures", () => {
    const raw = Buffer.from('{"action":"deleted"}');
    const signature = "sha256=" + createHmac("sha256", "secret").update(raw).digest("hex");
    expect(validWebhookSignature(raw, signature, "secret")).to.equal(true);
    expect(validWebhookSignature(Buffer.from('{}'), signature, "secret")).to.equal(false);
    for (const value of [undefined, "sha256=aa", [], signature.replace("sha256", "sha1")]) {
      expect(validWebhookSignature(raw, value, "secret")).to.equal(false);
    }
  });
  it("restricts callback destinations and expires state", () => {
    for (const path of ["https://evil.test", "//evil.test", "/\\evil.test", "/anonymize\r\nLocation: x"]) {
      expect(safeReturnTo(path)).to.equal("/connections");
    }
    expect(safeReturnTo("/anonymize/saved")).to.equal("/anonymize/saved");
    expect(() => consumeFlow({ state: "secret", expires: Date.now() - 1 }, "secret")).to.throw("invalid_auth_state");
    expect(() => consumeFlow({ state: "secret", expires: Date.now() + 1000 }, "wrong")).to.throw("invalid_auth_state");
  });
  it("preselects known repositories without defaulting to all repositories", () => {
    const url = new globalThis.URL(app.installationURL(123, [456, 789]));
    expect(url.pathname).to.match(/\/installations\/new\/permissions$/);
    expect(url.searchParams.getAll("repository_ids[]")).to.deep.equal(["456", "789"]);
    expect(app.installationURL(123, [])).not.to.include("/permissions");
  });
  it("renews a rejected installation token once without using OAuth", async () => {
    const previousFetch = globalThis.fetch;
    const sent = [];
    let current = "ghs_before";
    registerGitHubToken("ghs_original", { quotaKey: "installation:renew", renew: async force => {
      if (force) current = "ghs_after";
      return current;
    } });
    globalThis.fetch = async (_url, options) => {
      sent.push(new globalThis.Headers(options.headers).get("authorization"));
      return new globalThis.Response(JSON.stringify(sent.length === 1 ? { message: "Bad credentials" } : { id: 1 }), {
        status: sent.length === 1 ? 401 : 200, headers: { "content-type": "application/json" },
      });
    };
    try {
      const { octokit } = require("../src/core/GitHubUtils");
      const response = await octokit("ghs_original").request("GET /repos/owner/private");
      expect(response.data.id).to.equal(1);
      expect(sent).to.deep.equal(["token ghs_before", "token ghs_after"]);
    } finally { globalThis.fetch = previousFetch; }
  });

  it("downloads public files through raw URLs without sending a bearer token", async () => {
    const got = require("got");
    const originalStream = got.stream;
    const { Readable } = require("stream");
    let captured;
    let valid = true;
    const handle = "public-read:download-test";
    registerGitHubToken(handle, { quotaKey: "app-user:download", publicRepository: "other/public", renew: async () => {
      if (!valid) throw app.appError("github_app_access_required");
      return "ghu_private_credential";
    } });
    got.stream = (url, options) => { captured = { url, options }; return Readable.from(["file"]); };
    try {
      const GitHubStream = require("../src/core/source/GitHubStream").default;
      const source = Object.create(GitHubStream.prototype);
      source.data = { organization: "other", repoName: "public", commit: "abc" };
      const content = await source.downloadWithFallback(handle, "blob", "README.md");
      expect(captured).to.equal(undefined);
      let body = "";
      for await (const chunk of content) body += chunk;
      expect(body).to.equal("file");
      expect(captured.url).to.include("other/public");
      expect(captured.url).to.include("README.md");
      expect(captured.options.headers.authorization).to.equal(undefined);
      await captured.options.hooks.beforeRequest[0]();
      valid = false;
      await rejects(captured.options.hooks.beforeRequest[0](), "github_app_access_required");
    } finally { got.stream = originalStream; }
  });

  it("signs a short-lived App JWT with clock skew", () => {
    const previous = { enabled: config.GITHUB_APP_ENABLED, key: config.GITHUB_APP_PRIVATE_KEY, client: config.GITHUB_APP_CLIENT_ID };
    Object.assign(config, { GITHUB_APP_ENABLED: true, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_APP_CLIENT_ID: "Iv.test" });
    try {
      const jwt = app.appJWT(1000000);
      const [header, payload, signature] = jwt.split(".");
      const body = JSON.parse(Buffer.from(payload, "base64url"));
      expect(body).to.deep.equal({ iat: 940, exp: 1540, iss: "Iv.test" });
      expect(createVerify("RSA-SHA256").update(header + "." + payload).verify(publicKey, signature, "base64url")).to.equal(true);
    } finally {
      Object.assign(config, { GITHUB_APP_ENABLED: previous.enabled, GITHUB_APP_PRIVATE_KEY: previous.key, GITHUB_APP_CLIENT_ID: previous.client });
    }
  });
});

const describeMongo = process.env.TEST_MONGODB_URI ? describe : describe.skip;
describeMongo("GitHub App credential and repository integration", function () {
  this.timeout(15000);
  let owner, previousConfig, previousFetch, calls, server, base, session, authenticated;
  const data = (suffix = "1", expires = 3600) => ({ access_token: "ghu_access" + suffix, refresh_token: "ghr_refresh" + suffix,
    expires_in: expires, refresh_token_expires_in: 100000 });
  before(async () => {
    previousConfig = { ...config };
    Object.assign(config, { GITHUB_APP_ENABLED: true, GITHUB_APP_ID: "123", GITHUB_APP_CLIENT_ID: "Iv.test",
      GITHUB_APP_PRIVATE_KEY: pem, CREDENTIAL_KEYS: keys, CREDENTIAL_ACTIVE_KEY_ID: "test" });
    await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName: "github_app_test_" + Date.now() });
    await Credentials.createIndexes();
    await Installations.createIndexes();
    const api = express();
    api.use("/github/app/webhook", githubAppWebhook);
    api.use(express.json());
    api.use((req, _res, next) => {
      req.session = session;
      req.session.regenerate = done => done();
      req.user = authenticated ? { user: owner } : undefined;
      req.isAuthenticated = () => authenticated;
      req.login = (identity, done) => { req.user = identity; done(); };
      req.logout = done => done();
      next();
    });
    api.use("/github", githubAppRouter);
    api.use("/github", require("../src/server/routes/connection").router);
    server = await new Promise(resolve => { const listening = api.listen(0, "127.0.0.1", () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    globalThis.fetch = previousFetch;
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    Object.assign(config, previousConfig);
  });
  beforeEach(async () => {
    previousFetch = globalThis.fetch;
    session = { save: done => done(), githubConnectionCSRF: "csrf-test" };
    calls = [];
    await Credentials.deleteMany({}); await Users.deleteMany({}); await Installations.deleteMany({});
    app.clearAppTokenCache();
    authenticated = true;
    owner = await Users.create({ username: "owner", externalIDs: { github: "10" } });
  });
  afterEach(() => { globalThis.fetch = previousFetch; });
  // Stands in for ACCESS_CHECK_TTL_MS passing. Moving Date.now instead would
  // stall Octokit's throttler in later suites.
  const expireAccessChecks = () => app.expireAccessChecks();
  function mock(handler, scopeHandler) {
    globalThis.fetch = async (url, options) => {
      if (String(url).startsWith(base)) return previousFetch(url, options);
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ url: String(url), body, options });
      const result = String(url).endsWith("/token/scoped")
        ? scopeHandler ? await scopeHandler(body, options) : { status: 403 }
        : await handler(String(url), options, body);
      return new globalThis.Response(JSON.stringify(result.body || result), { status: result.status || 200, headers: { "content-type": "application/json", ...result.headers } });
    };
  }
  it("keeps OAuth and App grants separate, encrypted and migration-verifiable", async () => {
    await setCredential(owner.id, "legacy-secret");
    await app.saveAppGrant(owner.id, data());
    expect(await getCredentialToken(owner.id)).to.equal("legacy-secret");
    expect(await app.appUserToken(owner.id)).to.equal("ghu_access1");
    const raw = await mongoose.connection.db.collection("credentials").find({}).toArray();
    expect(JSON.stringify(raw)).not.to.include("ghr_refresh1");
    expect(JSON.stringify(raw)).not.to.include("ghu_access1");
    const projected = await Credentials.findOne({ ownerId: owner.id, provider: app.APP_PROVIDER }).lean();
    expect(projected.encryptedRefreshToken).to.equal(undefined);
    expect(projected.encryptedToken).to.equal(undefined);
    expect(await verifyCredentials(mongoose.connection.db, createTokenCipher(keys, "test"))).to.deep.equal({ checked: 2, legacy: 0 });
  });
  for (const legacy of [false, true]) {
    it(`reads gist files and comments with an App user grant (legacy: ${legacy})`, async () => {
      if (legacy) await setCredential(owner.id, "legacy-secret");
      await app.saveAppGrant(owner.id, data("old", -1));
      mock((url, options, body) => {
        if (url.includes("/login/oauth/access_token")) {
          expect(body.refresh_token).to.equal("ghr_refreshold");
          return data("new");
        }
        expect(new globalThis.Headers(options.headers).get("authorization")).to.equal("token ghu_accessnew");
        if (url.includes("/comments")) return [{ body: "comment", user: { login: "owner" } }];
        expect(url).to.include("/gists/example");
        return { description: "gist", files: { file: { filename: "file.txt", content: "hello" } } };
      });
      const Gist = require("../src/core/Gist").default;
      const Model = require("../src/core/model/anonymizedGists/anonymizedGists.model").default;
      const gist = new Gist(new Model({ owner: owner.id, source: { gistId: "example" } }));
      await gist.download();
      expect(gist.model.gist.files[0].content).to.equal("hello");
      expect(gist.model.gist.comments[0].body).to.equal("comment");
      expect(calls).to.have.length(3);
    });
  }
  for (const rejected of [false, true]) {
    it(`renews App gist access during comment pagination (401: ${rejected})`, async () => {
      await app.saveAppGrant(owner.id, data("old"));
      let pages = 0, refreshed = false;
      mock(async (url, options) => {
        if (url.includes("/login/oauth/access_token")) { refreshed = true; return data("new"); }
        const authorization = new globalThis.Headers(options.headers).get("authorization");
        if (url.includes("/comments")) {
          pages++;
          if (pages === 1) {
            expect(authorization).to.equal("token ghu_accessold");
            await Credentials.updateOne({ ownerId: owner.id, provider: app.APP_PROVIDER }, { $set: { expiresAt: new Date(0) } });
            if (rejected) return { status: 401, body: { message: "Bad credentials" } };
            return { body: [{ body: "first", user: { login: "owner" } }], headers: { link: '<https://api.github.com/gists/example/comments?page=2>; rel="next"' } };
          }
          expect(authorization).to.equal("token ghu_accessnew");
          return [{ body: "last", user: { login: "owner" } }];
        }
        return { files: {} };
      });
      const Gist = require("../src/core/Gist").default;
      const Model = require("../src/core/model/anonymizedGists/anonymizedGists.model").default;
      const gist = new Gist(new Model({ owner: owner.id, source: { gistId: "example" } }));
      await gist.download();
      expect(refreshed).to.equal(true);
      expect(pages).to.equal(2);
      expect(gist.model.gist.comments.map(c => c.body)).to.deep.equal(rejected ? ["last"] : ["first", "last"]);
    });
  }
  it("keeps legacy gist access but does not bypass revoked App grants", async () => {
    await setCredential(owner.id, "legacy-secret");
    const Gist = require("../src/core/Gist").default;
    const Model = require("../src/core/model/anonymizedGists/anonymizedGists.model").default;
    const gist = new Gist(new Model({ owner: owner.id, source: { gistId: "example" } }));
    expect(await gist.getToken()).to.equal("legacy-secret");
    await app.saveAppGrant(owner.id, data());
    await Credentials.updateOne({ ownerId: owner.id, provider: app.APP_PROVIDER }, { $set: { revoked: true } });
    await rejects(gist.download(), "github_app_reconnect_required");
  });
  it("serializes refresh and atomically rotates the token pair", async () => {
    await app.saveAppGrant(owner.id, data("old", -1));
    mock(async (_url, _options, body) => {
      expect(body.refresh_token).to.equal("ghr_refreshold");
      await new Promise(resolve => setTimeout(resolve, 30));
      return data("new");
    });
    const tokens = await Promise.all([app.appUserToken(owner.id), app.appUserToken(owner.id)]);
    expect(tokens).to.deep.equal(["ghu_accessnew", "ghu_accessnew"]);
    expect(calls).to.have.length(1);
    const row = await Credentials.findOne({ ownerId: owner.id, provider: app.APP_PROVIDER }).select("+encryptedRefreshToken").lean();
    expect(createTokenCipher(keys, "test").decrypt(row.encryptedRefreshToken, owner.id, app.APP_PROVIDER, "encryptedRefreshToken")).to.equal("ghr_refreshnew");
  });
  it("does not overwrite a login that races a refresh", async () => {
    await app.saveAppGrant(owner.id, data("old", -1));
    mock(async () => { await app.saveAppGrant(owner.id, data("login")); return data("stale"); });
    expect(await app.appUserToken(owner.id)).to.equal("ghu_accesslogin");
  });
  it("does not revive revoked grants or disabled users", async () => {
    await app.saveAppGrant(owner.id, data());
    await Credentials.updateOne({ ownerId: owner.id }, { $set: { revoked: true } });
    await rejects(app.appUserToken(owner.id), "github_app_reconnect_required");
    await app.saveAppGrant(owner.id, data());
    await Users.updateOne({ _id: owner._id }, { $set: { status: "banned" } });
    await rejects(app.appUserToken(owner.id), "github_app_reconnect_required");
  });
  it("never falls back to OAuth when an App cannot access the repository", async () => {
    await setCredential(owner.id, "legacy-secret"); await app.saveAppGrant(owner.id, data());
    mock(() => ({ installations: [] }));
    await rejects(app.selectRepositoryAccess(owner.id, "owner/private"), "github_app_access_required");
    const selected = await app.selectRepositoryAccess(owner.id, "owner/private", "oauth");
    expect(selected.token).to.equal("legacy-secret");
    expect(selected.binding.kind).to.equal("oauth");
  });
  it("opens public repository metadata and branches without an installation or OAuth", async () => {
    await app.saveAppGrant(owner.id, data());
    mock(url => {
      if (url.includes("/user/installations")) return { installations: [] };
      if (url.endsWith("/branches?per_page=100")) return [{ name: "main", commit: { sha: "abc123" } }];
      if (url.endsWith("/branches")) return [{ name: "main", commit: { sha: "abc123" } }];
      if (url.endsWith("/readme")) return { status: 404 };
      if (url.endsWith("/pages")) return { status: 404 };
      return { id: 7, private: false, visibility: "public", full_name: "other/public", name: "public", owner: { login: "other" }, default_branch: "main" };
    });
    const selected = await app.selectRepositoryAccess(owner.id, "other/public", "github-app");
    expect(selected.token).to.match(/^public-read:/);
    expect(await githubTokenContext(selected.token).renew()).to.equal("ghu_access1");
    expect(selected.binding).to.include({ kind: "github-app", publicRead: true, repositoryId: 7 });
    expect(selected.binding.installationId).to.equal(undefined);
    const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
    const model = await Repos.create({ repoId: "public-access", owner: owner.id, githubAccess: selected.binding });
    expect((await Repos.findById(model._id)).githubAccess.publicRead).to.equal(true);
    const { getRepositoryFromGitHub } = require("../src/core/source/GitHubRepository");
    const repository = await getRepositoryFromGitHub({ owner: "other", repo: "public", accessToken: selected.token });
    expect(repository.fullName).to.equal("other/public");
    expect((await repository.branches({ accessToken: selected.token }))[0].name).to.equal("main");
    expect(calls.some(call => call.url.includes("/access_tokens"))).to.equal(false);
    expect(calls.every(call => !String(call.options.headers.authorization || call.options.headers.Authorization).includes("legacy"))).to.equal(true);
  });
  it("requires explicit public visibility when selecting an uninstalled repository", async () => {
    await app.saveAppGrant(owner.id, data());
    for (const metadata of [{ id: 7, private: true }, { id: 7 }, { id: 7, private: false }, { id: 7, private: false, visibility: "internal" }, { private: false, visibility: "public" }]) {
      mock(url => url.includes("/user/installations") ? { installations: [] } : metadata);
      await rejects(app.selectRepositoryAccess(owner.id, "other/private", "github-app"), "github_app_access_required");
    }
  });
  it("rejects missing repositories and propagates upstream failures instead of using OAuth", async () => {
    await setCredential(owner.id, "legacy-secret");
    await app.saveAppGrant(owner.id, data());
    for (const [status, message] of [[404, "github_app_access_required"], [500, "github_unavailable"], [429, "github_rate_limit_exceeded"]]) {
      mock(url => url.includes("/user/installations") ? { installations: [] } : { status });
      await rejects(app.selectRepositoryAccess(owner.id, "other/missing", "github-app"), message);
    }
  });
  it("stops public source reads after visibility changes, deletion, or grant revocation", async () => {
    await app.saveAppGrant(owner.id, data());
    const binding = { kind: "github-app", publicRead: true, repositoryId: 7, revision: "public" };
    mock(() => ({ id: 7, private: false, visibility: "public" }));
    expect(await app.boundAppToken(owner.id, binding, "other/public")).to.match(/^public-read:/);
    for (const metadata of [{ id: 7, private: true }, { id: 7, private: false, visibility: "internal" }, { id: 7, private: false }, { status: 404 }, { id: 8, private: false, visibility: "public" }]) {
      expireAccessChecks();
      mock(() => metadata);
      await rejects(app.boundAppToken(owner.id, binding, "other/public"), "github_app_access_required");
    }
    await Credentials.updateOne({ ownerId: owner.id }, { $set: { revoked: true } });
    mock(() => { throw new Error("revoked grant must not reach GitHub"); });
    await rejects(app.boundAppToken(owner.id, binding, "other/public"), "github_app_reconnect_required");
  });
  it("refreshes an expired App grant before reading a public repository", async () => {
    await app.saveAppGrant(owner.id, data("old", -1));
    mock(url => url.includes("/login/oauth/access_token") ? data("new") : { id: 7, private: false, visibility: "public" });
    expect(await app.boundAppToken(owner.id, { kind: "github-app", publicRead: true, repositoryId: 7, revision: "public" }, "other/public"))
      .to.match(/^public-read:/);
  });
  it("renews a public token inside an existing Octokit traversal without changing owner or quota", async () => {
    await app.saveAppGrant(owner.id, data("old"));
    const sent = [];
    mock((url, options) => {
      if (url.includes("/login/oauth/access_token")) return data("new");
      if (url.includes("/git/trees/")) {
        sent.push(new globalThis.Headers(options.headers).get("authorization"));
        return { tree: [], truncated: false };
      }
      return { id: url.endsWith("/second") ? 8 : 7, private: false, visibility: "public" };
    });
    const binding = { kind: "github-app", publicRead: true, repositoryId: 7, revision: "public" };
    const token = await app.boundAppToken(owner.id, binding, "other/public");
    const oct = require("../src/core/GitHubUtils").octokit(token);
    await app.boundAppToken(owner.id, { ...binding, repositoryId: 8 }, "other/second");
    await oct.git.getTree({ owner: "other", repo: "public", tree_sha: "first" });
    await Credentials.updateOne({ ownerId: owner.id, provider: app.APP_PROVIDER }, { $set: { expiresAt: new Date(0) } });
    await oct.git.getTree({ owner: "other", repo: "public", tree_sha: "second" });
    expect(sent).to.deep.equal(["token ghu_accessold", "token ghu_accessnew"]);
    expect(githubQuotaKey(token)).to.equal(`app-user:${owner.id}`);
    expect(await githubTokenContext(token).renew()).to.equal("ghu_accessnew");
  });
  it("revalidates each public traversal independently after another repository binds the same user", async () => {
    await app.saveAppGrant(owner.id, data());
    let firstVisibility = "public";
    const sent = [];
    mock(url => {
      if (url.includes("/git/trees/")) { sent.push(url); return { tree: [] }; }
      return { id: url.endsWith("/first") ? 7 : 8, private: false,
        visibility: url.endsWith("/first") ? firstVisibility : "public" };
    });
    const binding = { kind: "github-app", publicRead: true, repositoryId: 7, revision: "public" };
    const first = await app.boundAppToken(owner.id, binding, "other/first");
    const second = await app.boundAppToken(owner.id, { ...binding, repositoryId: 8 }, "other/second");
    expect(first).not.to.equal(second);
    const { octokit } = require("../src/core/GitHubUtils");
    const firstClient = octokit(first), secondClient = octokit(second);
    await firstClient.git.getTree({ owner: "other", repo: "first", tree_sha: "one" });
    firstVisibility = "internal";
    expireAccessChecks();
    await rejects(firstClient.git.getTree({ owner: "other", repo: "first", tree_sha: "two" }), "github_app_access_required");
    firstVisibility = "private";
    await rejects(firstClient.git.getTree({ owner: "other", repo: "first", tree_sha: "three" }), "github_app_access_required");
    await secondClient.git.getTree({ owner: "other", repo: "second", tree_sha: "four" });
    expect(sent).to.have.length(2);
    const scopes = calls.filter(call => call.url.endsWith("/token/scoped"));
    expect(scopes).to.have.length(0);
    expect(githubQuotaKey(first)).to.equal(githubQuotaKey(second));
  });
  it("reuses the installation repository list across selections and refreshes it on a stale miss", async () => {
    await app.saveAppGrant(owner.id, data());
    let repositories = [{ id: 7, full_name: "owner/private", private: true }];
    mock(url => {
      if (url.includes("/user/installations?")) return { installations: [{ id: 4, app_id: 123, account: { login: "owner", type: "User" } }] };
      if (url.includes("/user/installations/4/repositories")) return { repositories };
      if (url.endsWith("/repositories/7") || url.endsWith("/repositories/8")) return { id: Number(url.split("/").pop()) };
      if (url.endsWith("/repos/owner/public")) return { id: 8, full_name: "owner/public", private: false, visibility: "public" };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { metadata: "read", contents: "read" }, suspended_at: null };
      if (url.endsWith("/access_tokens")) return { token: "ghs_installation", expires_at: new Date(Date.now() + 3600000).toISOString() };
      throw new Error("Unexpected request " + url);
    });
    const listings = () => calls.filter(c => c.url.includes("/user/installations?")).length;
    await Promise.all([1, 2, 3, 4].map(() => app.selectRepositoryAccess(owner.id, "owner/private")));
    expect(listings()).to.equal(1);
    // A recent list is trusted for a miss: the public repository is not refetched.
    expect((await app.selectRepositoryAccess(owner.id, "owner/public")).token).to.match(/^public-read:/);
    expect(listings()).to.equal(1);
    // Once the list is 30 s old, a miss looks again and finds a newly installed repository.
    repositories = [...repositories, { id: 8, full_name: "owner/public", private: false }];
    app.ageAppRepositoryLists(31000);
    const [a, b] = await Promise.all([app.selectRepositoryAccess(owner.id, "owner/public"), app.selectRepositoryAccess(owner.id, "owner/public")]);
    expect(listings()).to.equal(2);
    expect(a.binding.installationId).to.equal(4);
    expect(b.binding.installationId).to.equal(4);
  });
  it("retries with a fresh list when a reused list names a repository removed from the installation", async () => {
    await app.saveAppGrant(owner.id, data());
    let installed = [7, 8];
    mock((url, _options, body) => {
      if (url.includes("/user/installations?")) return { installations: [{ id: 4, app_id: 123, account: { login: "owner", type: "User" } }] };
      if (url.includes("/user/installations/4/repositories")) return { repositories: [
        { id: 7, full_name: "owner/private", private: true }, { id: 8, full_name: "owner/public", private: false },
      ].filter(r => installed.includes(r.id)) };
      if (url.endsWith("/repositories/7") || url.endsWith("/repositories/8")) return { id: Number(url.split("/").pop()) };
      if (url.endsWith("/repos/owner/public")) return { id: 8, full_name: "owner/public", private: false, visibility: "public" };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { metadata: "read", contents: "read" }, suspended_at: null };
      if (url.endsWith("/access_tokens")) return installed.includes(body.repository_ids[0])
        ? { token: "ghs_installation", expires_at: new Date(Date.now() + 3600000).toISOString() } : { status: 422 };
      throw new Error("Unexpected request " + url);
    });
    await app.selectRepositoryAccess(owner.id, "owner/private");
    installed = [7];
    // The reused list still names owner/public; minting fails and a fresh list sends it to public access.
    const selected = await app.selectRepositoryAccess(owner.id, "owner/public");
    expect(selected.token).to.match(/^public-read:/);
    expect(calls.filter(c => c.url.includes("/user/installations?"))).to.have.length(2);
  });
  it("does not require scoped-token minting for an uninstalled public repository", async () => {
    await app.saveAppGrant(owner.id, data());
    mock(url => url.includes("/user/installations") ? { installations: [] } :
      { id: 7, full_name: "other/public", private: false, visibility: "public" }, () => ({ status: 403 }));
    const selected = await app.selectRepositoryAccess(owner.id, "other/public", "github-app");
    expect(selected.token).to.match(/^public-read:/);
    expect(calls.some(call => call.url.endsWith("/token/scoped"))).to.equal(false);
    const client = require("../src/core/GitHubUtils").octokit(selected.token);
    const before = calls.length;
    await rejects(client.request("POST /repos/other/public/issues", { title: "must not write" }), "github_app_access_required");
    await rejects(client.request("GET /repos/other/private"), "github_app_access_required");
    await rejects(client.request("GET /repos/other/public/actions/secrets"), "github_app_access_required");
    await rejects(client.request("GET https://example.com/repos/other/public"), "github_app_access_required");
    expect(calls.length).to.equal(before);
  });
  it("rejects a replacement at the original name for repository and PR source reads", async () => {
    await app.saveAppGrant(owner.id, data());
    const binding = { kind: "github-app", publicRead: true, repositoryId: 7, revision: "public" };
    const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
    const PRs = require("../src/core/model/anonymizedPullRequests/anonymizedPullRequests.model").default;
    const Repository = require("../src/core/Repository").default;
    const PullRequest = require("../src/core/PullRequest").default;
    const resources = [
      new Repository(new Repos({ owner: owner.id, githubAccess: binding, source: { repositoryName: "other/original" } })),
      new PullRequest(new PRs({ owner: owner.id, githubAccess: binding, source: { repositoryFullName: "other/original" } })),
    ];
    mock(url => {
      if (url.endsWith("/repositories/7")) return { id: 7, private: false, visibility: "public", full_name: "other/renamed" };
      if (url.endsWith("/repos/other/original")) return { id: 8, private: false, visibility: "public" };
      throw new Error("unexpected source lookup");
    });
    for (const resource of resources) await rejects(resource.getToken(), "github_app_access_required");
    expect(calls.every(call => call.url.endsWith("/repos/other/original"))).to.equal(true);
    mock(() => ({ id: 7, private: false, visibility: "public" }));
    for (const resource of resources) expect(await resource.getToken()).to.match(/^public-read:/);
  });
  it("does not reinterpret missing or mixed installation bindings as public access", async () => {
    await app.saveAppGrant(owner.id, data());
    mock(() => { throw new Error("invalid binding must not reach GitHub"); });
    for (const binding of [
      { kind: "github-app", repositoryId: 7, revision: "one" },
      { kind: "github-app", publicRead: true, repositoryId: 7, installationId: 4, revision: "one" },
    ]) await rejects(app.boundAppToken(owner.id, binding, "other/public"), "github_app_reconnect_required");
  });
  it("checks the user's access before minting a repository-restricted token", async () => {
    await app.saveAppGrant(owner.id, data());
    const binding = { kind: "github-app", installationId: 4, repositoryId: 7, revision: "one" };
    mock((url) => {
      if (url.endsWith("/repositories/7")) return { id: 7 };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { metadata: "read", contents: "read", pull_requests: "read" }, suspended_at: null };
      if (url.endsWith("/access_tokens")) return { token: "ghs_installation", expires_at: new Date(Date.now() + 3600000).toISOString() };
      throw new Error("Unexpected request");
    });
    expect(await app.boundAppToken(owner.id, binding)).to.equal("ghs_installation");
    const mint = calls.find(c => c.url.endsWith("/access_tokens"));
    expect(mint.body.repository_ids).to.deep.equal([7]);
    expect(Object.values(mint.body.permissions)).to.deep.equal(["read", "read", "read"]);
    expect(githubQuotaKey("ghs_installation")).to.equal("installation:4");
    expect(calls[0].options.headers.Authorization).to.equal("Bearer ghu_access1");
    await app.boundAppToken(owner.id, binding);
    expect(calls.filter(c => c.url.endsWith("/access_tokens"))).to.have.length(1);
    expect(calls.filter(c => c.url.endsWith("/repositories/7"))).to.have.length(1);
    await app.boundAppToken(owner.id, binding, undefined, true);
    expect(calls.filter(c => c.url.endsWith("/repositories/7"))).to.have.length(2);
    expireAccessChecks();
    await app.boundAppToken(owner.id, binding);
    expect(calls.filter(c => c.url.endsWith("/repositories/7"))).to.have.length(3);
  });
  it("reuses a repository access check until it expires and never reuses a denial", async () => {
    await app.saveAppGrant(owner.id, data());
    const binding = { kind: "github-app", installationId: 4, repositoryId: 7, revision: "one" };
    let allowed = false;
    mock((url) => {
      if (url.endsWith("/repositories/7")) return allowed ? { id: 7 } : { status: 404 };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { metadata: "read", contents: "read" }, suspended_at: null };
      if (url.endsWith("/access_tokens")) return { token: "ghs_installation", expires_at: new Date(Date.now() + 3600000).toISOString() };
      throw new Error("Unexpected request");
    });
    await rejects(app.boundAppToken(owner.id, binding), "github_app_access_required");
    allowed = true;
    await Promise.all([app.boundAppToken(owner.id, binding), app.boundAppToken(owner.id, binding), app.boundAppToken(owner.id, binding)]);
    expect(calls.filter(c => c.url.endsWith("/repositories/7"))).to.have.length(2);
    // A revoked grant is read from MongoDB and denied before the cached check.
    await Credentials.updateOne({ ownerId: owner.id }, { $set: { revoked: true } });
    await rejects(app.boundAppToken(owner.id, binding), "github_app_reconnect_required");
  });
  it("checks an uninstalled public repository once while selecting and reading it", async () => {
    await app.saveAppGrant(owner.id, data());
    mock(url => {
      if (url.includes("/user/installations")) return { installations: [] };
      if (url.includes("/readme")) return { content: "" };
      return { id: 7, full_name: "other/public", private: false, visibility: "public" };
    });
    const selected = await app.selectRepositoryAccess(owner.id, "other/public", "github-app");
    const client = require("../src/core/GitHubUtils").octokit(selected.token);
    await client.repos.get({ owner: "other", repo: "public" });
    await client.repos.getReadme({ owner: "other", repo: "public" });
    // One check while selecting, then only the two real reads.
    expect(calls.filter(c => c.url.endsWith("/repos/other/public"))).to.have.length(2);
    expect(calls.filter(c => c.url.endsWith("/repos/other/public/readme"))).to.have.length(1);
  });
  it("denies forged installations and grants with write permissions", async () => {
    await app.saveAppGrant(owner.id, data());
    const binding = { kind: "github-app", installationId: 4, repositoryId: 7, revision: "one" };
    mock(url => url.endsWith("/repositories/7") ? { id: 7 } : { app_id: 999, permissions: { contents: "read" } });
    await rejects(app.boundAppToken(owner.id, binding), "github_app_access_required");
    mock(url => url.endsWith("/repositories/7") ? { id: 7 } : { app_id: 123, permissions: { contents: "read", issues: "write" } });
    await rejects(app.boundAppToken(owner.id, binding), "github_app_permissions_invalid");
    expect(calls.some(c => c.url.endsWith("/access_tokens"))).to.equal(false);
  });
  it("blocks removed user access even if an installation token was cached", async () => {
    await app.saveAppGrant(owner.id, data());
    mock(() => ({ status: 404, body: { message: "private secret details" } }));
    await rejects(app.boundAppToken(owner.id, { kind: "github-app", installationId: 4, repositoryId: 7, revision: "one" }), "github_app_access_required");
    expect(calls).to.have.length(1);
  });
  async function request(path, body, csrf = "csrf-test") {
    const response = await previousFetch(base + path, { method: body ? "POST" : "GET", redirect: "manual",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, location: response.headers.get("location"), data: await response.json().catch(() => null) };
  }
  it("allows OAuth revocation with an existing gist and keeps gist access working", async () => {
    await setCredential(owner.id, "legacy-secret");
    await app.saveAppGrant(owner.id, data());
    const Model = require("../src/core/model/anonymizedGists/anonymizedGists.model").default;
    const model = await Model.create({ owner: owner.id, gistId: "oauth-revoke-gist", source: { gistId: "example" } });
    mock((url, options, body) => {
      if (url.includes("/user/installations")) {
        expect(new globalThis.Headers(options.headers).get("authorization")).to.equal("Bearer ghu_access1");
        return { installations: [] };
      }
      if (url.includes("/grant")) {
        expect(options.method).to.equal("DELETE");
        expect(body.access_token).to.equal("legacy-secret");
        return {};
      }
      expect(new globalThis.Headers(options.headers).get("authorization")).to.equal("token ghu_access1");
      return url.includes("/comments") ? [] : { files: { file: { filename: "file.txt", content: "still accessible" } } };
    });
    const result = await request("/github/connections/disconnect-oauth", {});
    expect(result.status).to.equal(200);
    expect(await getCredentialToken(owner.id)).not.to.be.ok;
    const Gist = require("../src/core/Gist").default;
    const gist = new Gist(model);
    await gist.download();
    expect(gist.model.gist.files[0].content).to.equal("still accessible");
  });
  for (const status of [401, 503]) {
    it(`preserves OAuth when GitHub cannot verify the App grant (${status})`, async () => {
      await setCredential(owner.id, "legacy-secret");
      await app.saveAppGrant(owner.id, data());
      mock((url, options) => {
        expect(url).to.include("/user/installations");
        expect(options.method).not.to.equal("DELETE");
        return { status, body: { message: "unavailable" } };
      });
      const result = await request("/github/connections/disconnect-oauth", {});
      expect(result.status).to.equal(status === 401 ? 403 : 502);
      expect(result.data.error).to.equal(status === 401 ? "github_app_reconnect_required" : "github_unavailable");
      expect(await getCredentialToken(owner.id)).to.equal("legacy-secret");
      expect(calls).to.have.length(1);
    });
  }
  it("links App authorization to the existing OAuth account without replacing its grant", async () => {
    await setCredential(owner.id, "legacy-secret");
    owner.isAdmin = true; await owner.save();
    session.githubAppFlow = { state: "state", ownerId: owner.id, expires: Date.now() + 60000, returnTo: "/anonymize" };
    mock(url => url.includes("/login/oauth/access_token") ? data() : { id: 10, login: "owner" });
    const result = await request("/github/app/callback?state=state&code=code");
    expect(result.status).to.equal(302);
    expect(result.location).to.equal("/anonymize");
    expect(await Users.countDocuments()).to.equal(1);
    expect((await Users.findById(owner.id)).isAdmin).to.equal(true);
    expect(await getCredentialToken(owner.id)).to.equal("legacy-secret");
    expect(await app.appUserToken(owner.id)).to.equal("ghu_access1");
    expect(session.githubAppFlow).to.equal(undefined);
    const replay = await request("/github/app/callback?state=state&code=code");
    expect(replay.status).to.equal(400);
    expect(calls).to.have.length(3);
  });
  it("saves a verified private email during App registration", async () => {
    authenticated = false;
    session.githubAppFlow = { state: "state", expires: Date.now() + 60000, returnTo: "/dashboard" };
    mock(url => url.includes("/login/oauth/access_token") ? data() : url.includes("/user/emails?")
      ? [{ email: "private@example.com", primary: true, verified: true }]
      : { id: 20, login: "new-owner" });
    expect((await request("/github/app/callback?state=state&code=code")).location).to.equal("/dashboard");
    const created = await Users.findOne({ "externalIDs.github": "20" });
    expect(created.emails[0].email).to.equal("private@example.com");
    expect(created.emails[0].default).to.equal(true);
  });
  it("preserves an email preference saved while App sign-in retrieves emails", async () => {
    authenticated = false;
    session.githubAppFlow = { state: "state", expires: Date.now() + 60000, returnTo: "/dashboard" };
    mock(async url => {
      if (url.includes("/login/oauth/access_token")) return data();
      if (url.includes("/user/emails?")) {
        await Users.updateOne({ _id: owner._id }, { $set: { notificationEmail: "chosen@example.com" } });
        return [{ email: "github@example.com", primary: true, verified: true }];
      }
      return { id: 10, login: "owner" };
    });
    expect((await request("/github/app/callback?state=state&code=code")).location).to.equal("/dashboard");
    const current = await Users.findById(owner.id);
    expect(current.notificationEmail).to.equal("chosen@example.com");
    expect(current.emails).to.have.length(0);
  });
  it("signs an existing user in through the App without changing legacy access", async () => {
    authenticated = false;
    await setCredential(owner.id, "legacy-secret");
    session.githubAppFlow = { state: "state", expires: Date.now() + 60000, returnTo: "/dashboard" };
    mock(url => url.includes("/login/oauth/access_token") ? data() : { id: 10, login: "owner-renamed" });
    const result = await request("/github/app/callback?state=state&code=code");
    expect(result.location).to.equal("/dashboard");
    expect(await Users.countDocuments()).to.equal(1);
    expect(await getCredentialToken(owner.id)).to.equal("legacy-secret");
    expect(await app.appUserToken(owner.id)).to.equal("ghu_access1");
  });
  it("requires legacy verification for an older account before linking its GitHub ID", async () => {
    authenticated = false;
    await Users.updateOne({ _id: owner._id }, { $unset: { externalIDs: 1 } });
    session.githubAppFlow = { state: "state", expires: Date.now() + 60000, returnTo: "/gist-anonymize" };
    mock(url => url.includes("/login/oauth/access_token") ? data() : { id: 10, login: "owner" });
    const result = await request("/github/app/callback?state=state&code=code");
    expect(result.location).to.equal("/signin?recover=1");
    expect(session.githubRecovery.ownerId).to.equal(owner.id);
    expect(session.githubRecovery.githubId).to.equal("10");
    expect(await Credentials.countDocuments()).to.equal(0);
    expect((await Users.findById(owner.id)).externalIDs?.github).to.equal(undefined);
    const { verify } = require("../src/server/routes/connection");
    const identity = await new Promise((resolve, reject) => verify({ githubOAuthContext: session.githubRecovery },
      "verified-legacy", "", { id: "10", username: "owner" }, (error, user) => error ? reject(error) : resolve(user)));
    expect(identity.user.id).to.equal(owner.id);
    expect((await Users.findById(owner.id)).externalIDs.github).to.equal("10");
    expect(await getCredentialToken(owner.id)).to.equal("verified-legacy");
  });
  it("returns OAuth connections to the gist form and rejects callback replay", async () => {
    const strategy = require("passport")._strategy("github");
    const exchange = strategy._oauth2.getOAuthAccessToken;
    const profile = strategy.userProfile;
    strategy._oauth2.getOAuthAccessToken = (_code, _params, done) => done(null, "gist-oauth", "", {});
    strategy.userProfile = (_token, done) => done(null, { id: "10", username: "owner" });
    try {
      const start = await request("/github/login?returnTo=%2Fgist-anonymize%2Fsaved");
      const state = new URL(start.location).searchParams.get("state");
      const result = await request("/github/auth?code=test&state=" + state);
      expect(result.location).to.equal("/gist-anonymize/saved");
      expect(await getCredentialToken(owner.id)).to.equal("gist-oauth");
      expect((await request("/github/auth?code=test&state=" + state)).location).to.equal("/signin");
      await request("/github/login?returnTo=https%3A%2F%2Fevil.test");
      expect(session.githubOAuthFlow.returnTo).to.equal("/connections");
    } finally {
      strategy._oauth2.getOAuthAccessToken = exchange;
      strategy.userProfile = profile;
    }
  });
  it("rejects a different account during OAuth recovery before saving credentials", async () => {
    const { verify } = require("../src/server/routes/connection");
    await rejects(new Promise((resolve, reject) => verify({ githubOAuthContext: { ownerId: owner.id, githubId: "10", expires: Date.now() + 60000 } },
      "wrong-token", "", { id: "99", username: "owner" }, (error, user) => error ? reject(error) : resolve(user))), "github_identity_mismatch");
    expect(await Credentials.countDocuments()).to.equal(0);
    expect((await Users.findById(owner.id)).externalIDs.github).to.equal("10");
  });
  it("rejects linking a different GitHub identity", async () => {
    session.githubAppFlow = { state: "state", ownerId: owner.id, expires: Date.now() + 60000, returnTo: "/connections" };
    mock(url => url.includes("/login/oauth/access_token") ? data() : { id: 99, login: "other" });
    const result = await request("/github/app/callback?state=state&code=code");
    expect(result.status).to.equal(409);
    expect(await Credentials.countDocuments()).to.equal(0);
    expect(await Users.countDocuments()).to.equal(1);
  });
  it("reconnects an uninstalled public repository with a real user token", async () => {
    const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
    await app.saveAppGrant(owner.id, data());
    const CachedRepos = require("../src/core/model/repositories/repositories.model").default;
    const cached = await CachedRepos.create({ externalId: "gh_42", name: "other/old-public", url: "https://github.com/other/old-public" });
    const resource = await Repos.create({ repoId: "public-reconnect", owner: owner.id, status: "ready",
      source: { type: "GitHubStream", repositoryName: "other/old-public", repositoryId: cached.id, commit: "abc", branch: "main" },
      githubAccess: { kind: "github-app", repositoryId: 42, publicRead: true, revision: "old" } });
    mock((url, options) => {
      if (url.includes("/user/installations?")) return { installations: [] };
      if (url.endsWith("/repositories/42") || url.endsWith("/repos/other/public")) return {
        id: 42, full_name: "other/public", private: false, visibility: "public",
      };
      if (url.endsWith("/repos/other/public/commits/abc")) {
        expect(new globalThis.Headers(options.headers).get("authorization")).to.equal("Bearer ghu_access1");
        return { sha: "abc" };
      }
      throw new Error("Unexpected request " + url);
    });
    const body = { type: "repository", id: resource.repoId, connection: "github-app" };
    expect((await request("/github/connections/migrate", { ...body, preview: true })).status).to.equal(200);
    expect((await CachedRepos.findById(cached.id)).name).to.equal("other/old-public");
    const repaired = await request("/github/connections/migrate", body);
    expect(repaired.status).to.equal(200);
    expect(repaired.data.fullName).to.equal("other/public");
    expect((await Repos.findById(resource.id)).githubAccess.publicRead).to.equal(true);
    expect((await Repos.findById(resource.id)).source.repositoryName).to.equal("other/public");
    expect((await CachedRepos.findById(cached.id)).name).to.equal("other/public");
  });

  for (const permission of ["granted", "missing", "replacement", "missing-commit"]) {
    it(`repairs a public binding after the source becomes private (${permission})`, async () => {
      const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
      await app.saveAppGrant(owner.id, data());
      const resource = await Repos.create({ repoId: "visibility-" + permission, owner: owner.id, status: "ready",
        source: { type: "GitHubStream", repositoryName: "owner/repo", commit: "pinned", branch: "main" },
        options: { terms: ["author"], update: false },
        githubAccess: { kind: "github-app", repositoryId: 42, publicRead: true, revision: "original" } });
      const before = resource.toObject();
      mock(url => {
        if (url.includes("/user/installations?")) return { installations: [{ id: 4, app_id: 123, account: { id: 10, login: "owner", type: "User" } }] };
        if (url.includes("/user/installations/4/repositories")) return { repositories: permission === "missing" ? [] : [
          { id: permission === "replacement" ? 99 : 42, full_name: "owner/repo", private: true, visibility: "private" },
        ] };
        if (url.endsWith("/repos/owner/repo") || url.endsWith("/repositories/42")) return { id: 42, full_name: "owner/repo", private: true, visibility: "private" };
        if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { contents: "read", metadata: "read" } };
        if (url.endsWith("/access_tokens")) return { token: "ghs_private", expires_at: new Date(Date.now() + 3600000).toISOString() };
        if (url.endsWith("/repos/owner/repo/commits/pinned")) return permission === "missing-commit" ? { status: 404 } : { sha: "pinned" };
        throw new Error("Unexpected request " + url);
      });
      await rejects(app.boundAppToken(owner.id, resource.githubAccess, "owner/repo"), "github_app_access_required");
      const result = await request("/github/connections/migrate", { type: "repository", id: resource.repoId, connection: "github-app" });
      const after = await Repos.findById(resource.id);
      expect(after.repoId).to.equal(before.repoId);
      expect(after.toObject().source).to.deep.equal(before.source);
      expect(after.toObject().options).to.deep.equal(before.options);
      expect(after.status).to.equal("ready");
      if (permission === "granted") {
        expect(result.status).to.equal(200);
        expect(after.githubAccess.publicRead).not.to.equal(true);
        expect(after.githubAccess.installationId).to.equal(4);
        expect(after.githubAccess.repositoryId).to.equal(42);
        expect(await app.boundAppToken(owner.id, after.githubAccess, "owner/repo")).to.equal("ghs_private");
      } else {
        expect(result.status).to.equal(403);
        expect(after.toObject().githubAccess).to.deep.equal(before.githubAccess);
      }
    });
  }

  it("recovers a renamed private pull request through its stable repository ID", async () => {
    const PRs = require("../src/core/model/anonymizedPullRequests/anonymizedPullRequests.model").default;
    await app.saveAppGrant(owner.id, data());
    const resource = await PRs.create({ pullRequestId: "renamed-pr", owner: owner.id, status: "ready",
      source: { repositoryFullName: "owner/old-name", pullRequestId: 7 }, options: { terms: ["owner"] },
      githubAccess: { kind: "github-app", repositoryId: 42, installationId: 3, revision: "old" } });
    mock(url => {
      if (url.includes("/user/installations?")) return { installations: [{ id: 4, app_id: 123, account: { id: 10, login: "owner", type: "User" } }] };
      if (url.includes("/user/installations/4/repositories")) return { repositories: [
        { id: 99, full_name: "owner/old-name", private: true }, { id: 42, full_name: "owner/new-name", private: true },
      ] };
      if (url.endsWith("/repositories/42")) return { id: 42 };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { contents: "read", metadata: "read" } };
      if (url.endsWith("/access_tokens")) return { token: "ghs_reinstalled", expires_at: new Date(Date.now() + 3600000).toISOString() };
      if (url.endsWith("/repos/owner/new-name/pulls/7")) return { number: 7 };
      throw new Error("Unexpected request " + url);
    });
    const body = { type: "pull-request", id: resource.pullRequestId, connection: "github-app" };
    expect((await request("/github/connections/migrate", { ...body, preview: true })).status).to.equal(200);
    expect((await PRs.findById(resource.id)).githubAccess.installationId).to.equal(3);
    expect((await request("/github/connections/migrate", body)).status).to.equal(200);
    const repaired = await PRs.findById(resource.id);
    expect(repaired.githubAccess.repositoryId).to.equal(42);
    expect(repaired.githubAccess.installationId).to.equal(4);
    expect(repaired.source.repositoryFullName).to.equal("owner/new-name");
    expect(repaired.source.pullRequestId).to.equal(7);
    expect(repaired.pullRequestId).to.equal("renamed-pr");
  });

  it("migrates only the owner's resource after checking its configured commit", async () => {
    const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
    await app.saveAppGrant(owner.id, data());
    const resource = await Repos.create({ repoId: "migration-resource", owner: owner.id, status: "ready",
      source: { type: "GitHubStream", repositoryName: "owner/private", commit: "abc123", branch: "main" },
      options: { terms: ["owner"], update: true } });
    mock(url => {
      if (url.includes("/user/installations?")) return { installations: [{ id: 4, app_id: 123, account: { id: 10, login: "owner", type: "User" } }] };
      if (url.includes("/user/installations/4/repositories")) return { repositories: [{ id: 7, full_name: "owner/private" }] };
      if (url.endsWith("/repositories/7")) return { id: 7 };
      if (url.endsWith("/app/installations/4")) return { app_id: 123, permissions: { contents: "read", metadata: "read" } };
      if (url.endsWith("/access_tokens")) return { token: "ghs_migration", expires_at: new Date(Date.now() + 3600000).toISOString() };
      if (url.endsWith("/commits/abc123")) return { sha: "abc123" };
      throw new Error("Unexpected request");
    });
    const body = { type: "repository", id: resource.repoId, connection: "github-app" };
    expect((await request("/github/connections/migrate", body, "bad")).status).to.equal(403);
    expect((await request("/github/connections/migrate", { ...body, preview: true })).status).to.equal(200);
    expect((await Repos.findById(resource.id)).githubAccess).to.equal(undefined);
    expect((await request("/github/connections/migrate", body)).status).to.equal(200);
    const migrated = await Repos.findById(resource.id);
    expect(migrated.githubAccess.kind).to.equal("github-app");
    expect(migrated.source.toObject()).to.deep.equal(resource.source.toObject());
    expect(migrated.options.terms).to.deep.equal(["owner"]);
    expect(migrated.repoId).to.equal("migration-resource");
    expect(calls.some(c => c.url.endsWith("/commits/abc123"))).to.equal(true);
    const stranger = await Users.create({ username: "stranger", externalIDs: { github: "11" } });
    owner = stranger;
    expect((await request("/github/connections/migrate", body)).status).to.equal(404);
  });
  it("checks repository access with signed lifecycle events and rejects forged deliveries", async () => {
    config.GITHUB_APP_WEBHOOK_SECRET = "webhook-secret";
    const body = JSON.stringify({ action: "deleted", installation: { id: 4, app_id: 123 } });
    const send = signature => previousFetch(base + "/github/app/webhook", { method: "POST", body,
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "installation", "X-Hub-Signature-256": signature } });
    expect((await send("sha256=aa")).status).to.equal(401);
    const signature = "sha256=" + createHmac("sha256", "webhook-secret").update(body).digest("hex");
    expect((await send(signature)).status).to.equal(204);
    expect((await send(signature)).status).to.equal(204);
    expect((await Installations.findOne({ installationId: 4 })).blocked).to.equal(true);
    expect(await Installations.countDocuments()).to.equal(1);
  });

  async function webhook(event, payload) {
    config.GITHUB_APP_WEBHOOK_SECRET = "webhook-secret";
    const body = JSON.stringify(payload);
    return previousFetch(base + "/github/app/webhook", { method: "POST", body,
      headers: { "Content-Type": "application/json", "X-GitHub-Event": event,
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", "webhook-secret").update(body).digest("hex") } });
  }

  it("recovers a failed installation webhook on subsequent repository access", async () => {
    await app.saveAppGrant(owner.id, data());
    let unavailable = true;
    mock(url => {
      if (url.endsWith("/repositories/7")) return { id: 7 };
      if (url.endsWith("/access_tokens")) return { token: "ghs_recovered", expires_at: new Date(Date.now() + 3600000).toISOString() };
      if (unavailable) return { status: 503, body: {} };
      return { id: 4, app_id: 123, account: { id: 10, login: "owner", type: "User" }, permissions: { contents: "read" } };
    });
    expect((await webhook("installation_repositories", { action: "added", installation: { id: 4, app_id: 123 } })).status).to.equal(503);
    expect((await Installations.findOne({ installationId: 4 })).reconciliationPending).to.equal(true);
    unavailable = false;
    expect(await app.boundAppToken(owner.id, { kind: "github-app", repositoryId: 7, installationId: 4, revision: "r" })).to.equal("ghs_recovered");
    expect((await Installations.findOne({ installationId: 4 })).blocked).to.equal(false);
  });

  it("blocks a deleted installation even when the picker list update fails", async () => {
    const UserRepositories = require("../src/core/model/user-repositories").UserRepositoryModel;
    const original = UserRepositories.deleteMany;
    UserRepositories.deleteMany = async () => { throw new Error("picker write failed"); };
    try {
      expect((await webhook("installation", { action: "deleted", installation: { id: 4, app_id: 123 } })).status).to.equal(503);
    } finally { UserRepositories.deleteMany = original; }
    expect((await Installations.findOne({ installationId: 4 })).blocked).to.equal(true);
  });

  it("does not let an in-flight installation check undo a deletion", async () => {
    await Installations.create({ appId: "123", installationId: 4, revision: "old", blocked: true, reconciliationPending: true });
    mock(async () => {
      await webhook("installation", { action: "deleted", installation: { id: 4, app_id: 123 } });
      return { id: 4, app_id: 123, account: { id: 10, login: "owner", type: "User" } };
    });
    await app.reconcileInstallation(4, "old");
    expect((await Installations.findOne({ installationId: 4 })).blocked).to.equal(true);
  });

  it("reconciles replayed revocations without revoking a new working grant", async () => {
    const payload = { action: "revoked", sender: { id: 10 } };
    await app.saveAppGrant(owner.id, data());
    mock(() => ({ status: 401, body: {} }));
    expect((await webhook("github_app_authorization", payload)).status).to.equal(204);
    expect((await Credentials.findOne({ ownerId: owner.id })).revoked).to.equal(true);
    await app.saveAppGrant(owner.id, data("new"));
    mock(() => ({ id: 10 }));
    expect((await webhook("github_app_authorization", payload)).status).to.equal(204);
    expect((await Credentials.findOne({ ownerId: owner.id })).revoked).to.equal(false);
    mock(async () => {
      await app.saveAppGrant(owner.id, data("racing"));
      return { status: 401, body: {} };
    });
    await webhook("github_app_authorization", payload);
    expect((await Credentials.findOne({ ownerId: owner.id })).revoked).to.equal(false);
  });

  it("leaves the current grant intact when revocation reconciliation is unavailable", async () => {
    await app.saveAppGrant(owner.id, data("expired", -1));
    mock(() => ({ status: 503, body: {} }));
    expect((await webhook("github_app_authorization", { action: "revoked", sender: { id: 10 } })).status).to.equal(503);
    expect((await Credentials.findOne({ ownerId: owner.id })).revoked).to.equal(false);
  });

  it("rejects a stale source edit before clearing files or changing status", async () => {
    const Repos = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
    const Repository = require("../src/core/Repository").default;
    const model = await Repos.create({ repoId: "edit-race", owner: owner.id, status: "ready",
      githubAccess: { kind: "oauth", revision: "old" } });
    const repo = new Repository(model);
    let cleared = false;
    repo.resetSate = async () => { cleared = true; };
    await Repos.updateOne({ _id: model._id }, { $set: { githubAccess: { kind: "github-app", revision: "new", repositoryId: 7, installationId: 4 } } });
    await rejects(repo.remove({ accessRevision: "old" }), "connection_changed");
    expect(cleared).to.equal(false);
    expect((await Repos.findById(model._id)).status).to.equal("ready");
  });

});
