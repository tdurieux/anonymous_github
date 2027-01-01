const { URL } = require("node:url");
const { expect } = require("chai");
require("ts-node/register/transpile-only");
const mongoose = require("mongoose");
const config = require("../src/config").default;
const Repo = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
const Users = require("../src/core/model/users/users.model").default;
const { BillingGrant } = require("../src/core/billing/models");
const { renderEmail } = require("../src/core/email-template");
const { sendRepositoryDigest, notifyRepositoryExpired, runRepositoryDigests, DIGEST_INTERVAL_MS, resetDigestBackoff } = require("../src/core/repository-expiration-email");
const { emailHistoryCollection } = require("../src/core/email-history");
const { notifyPaymentOverdue } = require("../src/core/billing/overdue-email");

const DAY = 86400000;

describe("email template", () => {
  it("renders matching HTML and text bodies with escaped content and no remote assets", () => {
    const { html, text } = renderEmail({ preview: "Preview <line>", title: "Title & more", paragraphs: ["First <b>paragraph</b>"],
      items: [{ label: "repo-<1>", detail: "Expires 1 May" }], action: { label: "Open", url: "https://anonymous.example.com/dashboard?a=1&b=2" },
      closing: ["Closing"], reason: "Why you get this" });
    expect(html).to.include("Title &amp; more").and.include("First &lt;b&gt;paragraph&lt;/b&gt;").and.include("repo-&lt;1&gt;");
    expect(html).to.include('href="https://anonymous.example.com/dashboard?a=1&amp;b=2"');
    expect(html).not.to.match(/<img|<script|<link|@import|url\(/i);
    expect(text).to.include("Title & more").and.include("First <b>paragraph</b>").and.include("- repo-<1>: Expires 1 May")
      .and.include("Open: https://anonymous.example.com/dashboard?a=1&b=2").and.include("Why you get this");
  });
});

const uri = process.env.BILLING_TEST_MONGODB_URI;
(uri ? describe : describe.skip)("expiration and overdue emails with MongoDB", function () {
  this.timeout(15000);
  const original = { ...config };
  const realFetch = global.fetch;
  let sent, ownerId;
  const now = new Date("2026-12-24T12:00:00Z");
  const repo = (repoId, fields) => Repo.create({ repoId, owner: ownerId, status: "ready", options: { expirationMode: "remove", expirationDate: new Date(now.getTime() + 5 * DAY) }, ...fields });
  before(async () => {
    if (!/^billing_test_/.test(new URL(uri).pathname.slice(1))) throw new Error("Use a disposable billing_test_ database");
    await mongoose.connect(uri);
    await Promise.all([Repo.init(), Users.init(), BillingGrant.init()]);
  });
  beforeEach(async () => {
    Object.assign(config, { RESEND_API_KEY: "test-key", EMAIL_FROM: "noreply@example.com", APP_HOSTNAME: "https://anonymous.example.com" });
    await Promise.all([Repo.deleteMany({}), BillingGrant.deleteMany({}), Users.deleteMany({ username: /^digest-/ }), emailHistoryCollection().deleteMany({})]);
    resetDigestBackoff();
    ownerId = (await Users.create({ username: "digest-owner", emails: [{ email: "owner@example.com", default: true }] }))._id;
    sent = [];
    global.fetch = async (url, options) => { sent.push({ url, body: JSON.parse(options.body), headers: options.headers }); return { ok: true, status: 200 }; };
  });
  afterEach(() => { global.fetch = realFetch; });
  after(async () => { Object.assign(config, original); await mongoose.disconnect(); });

  it("lists expired, expiring and grace-period repositories in one email", async () => {
    await repo("soon", {});
    await repo("far-future", { options: { expirationMode: "remove", expirationDate: new Date(now.getTime() + 60 * DAY) } });
    await repo("gone", { status: "expired", options: { expirationMode: "redirect", expirationDate: new Date(now.getTime() - 2 * DAY) } });
    await repo("ancient", { status: "expired", options: { expirationMode: "remove", expirationDate: new Date(now.getTime() - 90 * DAY) } });
    await repo("grace", { options: { expirationMode: "never" }, billingNeverExpiresUntil: new Date(now.getTime() + 20 * DAY) });
    await repo("paid", { options: { expirationMode: "never" }, billingNeverExpiresUntil: new Date(now.getTime() + 80 * DAY) });
    await sendRepositoryDigest(ownerId, now);
    expect(sent).to.have.length(1);
    const { body } = sent[0];
    expect(body.from).to.equal("Anonymous GitHub <noreply@example.com>");
    expect(body.to).to.deep.equal(["owner@example.com"]);
    expect(body.subject).to.equal("Your anonymized repositories expire soon");
    expect(body.text).to.include("- grace: Expires 13 January 2027").and.include("- soon: Expires 29 December 2026").and.include("- gone: Redirects since 22 December 2026");
    expect(body.text).not.to.include("far-future").and.not.to.include("ancient").and.not.to.include("paid");
    expect(body.text).to.include("https://anonymous.example.com/dashboard").and.include("at most one expiration email per week");
    expect(body.html).to.include("<table");
  });

  it("sends at most one email a week and reports what is left the following week", async () => {
    await repo("first", {});
    await sendRepositoryDigest(ownerId, now);
    const second = await repo("second", { status: "expired", options: { expirationMode: "remove", expirationDate: new Date(now.getTime() + DAY) } });
    await notifyRepositoryExpired(second._id, new Date(now.getTime() + DAY));
    await sendRepositoryDigest(ownerId, new Date(now.getTime() + 2 * DAY));
    expect(sent).to.have.length(1);
    const nextWeek = new Date(now.getTime() + DIGEST_INTERVAL_MS + 2 * DAY);
    await runRepositoryDigests(nextWeek);
    expect(sent).to.have.length(2);
    expect(sent[1].body.text).to.include("second").and.not.to.include("first");
    expect(sent[1].body.subject).to.equal("Your Anonymous GitHub repository has expired");
    // Nothing new: no email, and the weekly slot is not used up.
    await runRepositoryDigests(new Date(nextWeek.getTime() + DIGEST_INTERVAL_MS + DAY));
    expect(sent).to.have.length(2);
  });

  it("sends once when several workers run together, and warns again for a new date", async () => {
    const r = await repo("busy", {});
    await Promise.all([sendRepositoryDigest(ownerId, now), sendRepositoryDigest(ownerId, now), runRepositoryDigests(now)]);
    expect(sent).to.have.length(1);
    await Repo.updateOne({ _id: r._id }, { $set: { "options.expirationDate": new Date(now.getTime() + 12 * DAY) } });
    await runRepositoryDigests(new Date(now.getTime() + DIGEST_INTERVAL_MS + 1));
    expect(sent).to.have.length(2);
  });

  it("skips owners without an address and does nothing when email is not configured", async () => {
    await repo("quiet", {});
    config.RESEND_API_KEY = "";
    await runRepositoryDigests(now);
    config.RESEND_API_KEY = "test-key";
    await Users.updateOne({ _id: ownerId }, { $set: { emails: [] } });
    await runRepositoryDigests(now);
    expect(sent).to.have.length(0);
    expect((await Users.findById(ownerId).select("+repositoryDigestSentAt").lean()).repositoryDigestSentAt).to.equal(undefined);
  });

  it("stays under the daily limit and warns about the soonest expirations first", async () => {
    config.REPOSITORY_DIGEST_DAILY_LIMIT = 2;
    try {
      const owners = [];
      for (const [name, days] of [["late", 13], ["soonest", 1], ["middle", 6]]) {
        const user = await Users.create({ username: `digest-${name}`, emails: [{ email: `${name}@example.com`, default: true }] });
        owners.push(user);
        await Repo.create({ repoId: name, owner: user._id, status: "ready", options: { expirationMode: "remove", expirationDate: new Date(now.getTime() + days * DAY) } });
      }
      await runRepositoryDigests(now);
      expect(sent.map(s => s.body.to[0])).to.deep.equal(["soonest@example.com", "middle@example.com"]);
      // The owner left out is not marked, so a later run reaches them.
      expect((await Users.findOne({ username: "digest-late" }).select("+repositoryDigestSentAt").lean()).repositoryDigestSentAt).to.equal(undefined);
      await notifyRepositoryExpired((await Repo.findOne({ repoId: "late" }))._id, now);
      expect(sent).to.have.length(2);
      config.REPOSITORY_DIGEST_DAILY_LIMIT = 3;
      await runRepositoryDigests(now);
      expect(sent.map(s => s.body.to[0])).to.include("late@example.com");
    } finally { config.REPOSITORY_DIGEST_DAILY_LIMIT = 60; }
  });

  it("releases its claims when the provider refuses, and pauses after a quota refusal", async () => {
    const r = await repo("refused", {});
    const other = await Users.create({ username: "digest-other", emails: [{ email: "other@example.com", default: true }] });
    await Repo.create({ repoId: "other", owner: other._id, status: "ready", options: { expirationMode: "remove", expirationDate: new Date(now.getTime() + 3 * DAY) } });
    let attempts = 0;
    global.fetch = async () => { attempts++; return { ok: false, status: 429 }; };
    await runRepositoryDigests(now);
    expect(attempts).to.equal(1);
    expect((await Users.findById(ownerId).select("+repositoryDigestSentAt").lean()).repositoryDigestSentAt ?? null).to.equal(null);
    expect((await Repo.findById(r._id).select("+expirationWarningClaimedFor").lean()).expirationWarningClaimedFor ?? null).to.equal(null);
    await runRepositoryDigests(now);
    expect(attempts).to.equal(1);
    resetDigestBackoff();
    global.fetch = async (url, options) => { sent.push({ body: JSON.parse(options.body) }); return { ok: true, status: 200 }; };
    await runRepositoryDigests(now);
    expect(sent.map(s => s.body.to[0]).sort()).to.deep.equal(["other@example.com", "owner@example.com"]);
  });

  it("emails an overdue subscription once per invoice with its grace deadline", async () => {
    const until = new Date("2026-12-12T13:18:54Z");
    await BillingGrant.create({ _id: "sub_1", owner: String(ownerId), scope: `user:${ownerId}`, planId: "author_monthly", status: "past_due", until });
    await repo("forever", { options: { expirationMode: "never" }, billingNeverExpiresUntil: new Date(until.getTime() + 90 * DAY) });
    await Promise.all([notifyPaymentOverdue("sub_1", "in_1", { value: 500, currency: "eur" }), notifyPaymentOverdue("sub_1", "in_1", { value: 500, currency: "eur" })]);
    expect(sent).to.have.length(1);
    const { body, headers } = sent[0];
    expect(body.subject).to.equal("Your Anonymous GitHub payment did not go through");
    expect(body.text).to.include("€5.00").and.include("ended on 12 December 2026").and.include("- forever: Online until 12 March 2027")
      .and.include("Pay overdue invoice: https://anonymous.example.com/profile?billing=overdue");
    expect(headers["Idempotency-Key"]).to.equal("billing-overdue/sub_1/in_1");
    global.fetch = async () => ({ ok: false, status: 429 });
    await notifyPaymentOverdue("sub_1", "in_2");
    global.fetch = async (url, options) => { sent.push({ url, body: JSON.parse(options.body), headers: options.headers }); return { ok: true, status: 200 }; };
    expect(sent).to.have.length(1);
    await notifyPaymentOverdue("sub_1", "in_2");
    expect(sent).to.have.length(2);
    await BillingGrant.updateOne({ _id: "sub_1" }, { $set: { status: "active" } });
    await notifyPaymentOverdue("sub_1", "in_3");
    expect(sent).to.have.length(2);
  });
});
