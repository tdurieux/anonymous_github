const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
require("ts-node/register/transpile-only");
const { appPaths, isAppPath, isCrawler, renderPage, robotsTxt, searchIndexing, sitemapXml } = require("../src/server/search-indexing");

const robots = url => {
  const headers = {};
  let passed = false;
  searchIndexing({ path: url }, { setHeader: (name, value) => { headers[name] = value; } }, () => { passed = true; });
  expect(passed).to.equal(true);
  return headers["X-Robots-Tag"];
};

describe("search indexing", function () {
  it("keeps anonymized content and private pages out of search results", function () {
    for (const url of ["/r/a", "/r/a/README.md", "/repository/a", "/w/a/", "/pr/a", "/gist/a", "/api/repo/a/file/b.py", "/anonymize/a", "/status/a", "/dashboard", "/admin/", "/zz", "/faq/x", "/robots.txt/x", "/constructor"])
      expect(robots(url), url).to.equal("noindex, nofollow");
    for (const url of ["/", "/faq", "/faq/", "/FAQ", "/signin", "/script/core.min.js", "/css/a.css", "/imgs/share.png", "/robots.txt", "/sitemap.xml"])
      expect(robots(url), url).to.equal(undefined);
  });

  it("lets search engines see noindex and keeps other crawlers out", function () {
    const [engines, others] = robotsTxt("example.org").split("User-agent: *");
    expect(engines).to.include("User-agent: Googlebot").and.to.include("Allow: /").and.not.to.include("Disallow");
    for (const area of ["/r/", "/w/", "/pr/", "/gist/", "/repository/"]) expect(others).to.include(`Disallow: ${area}\n`);
    expect(others).to.include("Sitemap: https://example.org/sitemap.xml");
    expect(sitemapXml("example.org").match(/<loc>[^<]+/g)).to.deep.equal(["<loc>https://example.org/", "<loc>https://example.org/faq"]);
  });

  it("knows the same addresses as the app", function () {
    const routes = fs.readFileSync(path.join(__dirname, "../public/script/routes.js"), "utf8");
    const paths = [...routes.matchAll(/^\{"?path"?: ?"([^"]+)"/gm)].map(match => match[1]);
    expect(appPaths).to.have.members(paths.filter(name => !["/404", "/:pathMatch(.*)*"].includes(name)));
    for (const url of ["/", "/anonymize", "/anonymize/a/", "/r/a", "/r/a/b/c.py", "/admin", "/conference/new", "/Dashboard"]) expect(isAppPath(url), url).to.equal(true);
    for (const url of ["/404", "/zz", "/wp-login.php", "/r/", "/admin/zz", "/faq/x"]) expect(isAppPath(url), url).to.equal(false);
  });

  it("describes public pages and says nothing about anonymized content", function () {
    const template = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
    const home = renderPage(template, "/", "example.org", "<h1>$& ready</h1>");
    expect(home).to.include('<link rel="canonical" href="https://example.org/" />').and.to.include('name="description"').and.to.include("<h1>$& ready</h1>");
    const mirror = renderPage(template, "/r/secret-paper/x", "example.org");
    expect(mirror).to.include("<title>Anonymous GitHub</title>").and.not.to.include("canonical").and.not.to.include("secret-paper");
    expect(template).not.to.match(/google|gstatic/);
  });

  it("gives public pages the title the app gives them", function () {
    const routes = fs.readFileSync(path.join(__dirname, "../public/script/routes.js"), "utf8");
    for (const url of ["/", "/faq", "/signin"]) {
      const title = routes.match(new RegExp(`path: "${url}",.*?title: "([^"]+)"`))[1];
      expect(renderPage("<title></title>", url, "example.org")).to.include(`<title>${title}</title>`);
    }
  });

  it("tells crawlers from browsers", function () {
    const from = agent => isCrawler({ headers: { "user-agent": agent } });
    expect(from("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).to.equal(true);
    expect(from("Slackbot-LinkExpanding 1.0")).to.equal(true);
    expect(from("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36")).to.equal(false);
    expect(from("Mozilla/5.0 (Linux; Android 9; CUBOT X19) Chrome/80 Mobile")).to.equal(false);
    expect(from(undefined)).to.equal(false);
  });
});
