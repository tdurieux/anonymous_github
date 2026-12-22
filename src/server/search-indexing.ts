import type { Request, Response, NextFunction } from "express";

// What search engines may show: the public pages of the service, never an
// anonymized repository, pull request, gist, or website.

interface PublicPage {
  title: string;
  description: string;
}

const publicPages: Record<string, PublicPage> = {
  "/": {
    title: "Anonymous GitHub – Share the code, not the author",
    description:
      "Anonymize a GitHub repository, pull request, or gist for double-blind review. Names, labs, and emails are redacted, and reviewers browse a read-only mirror.",
  },
  "/faq": {
    title: "FAQ – Anonymous GitHub",
    description:
      "How Anonymous GitHub anonymizes repositories for double-blind review: GitHub permissions, supported file formats, expiration, updates, and limits.",
  },
  "/signin": {
    title: "Sign in – Anonymous GitHub",
    description:
      "Sign in with GitHub to anonymize a repository, pull request, or gist for double-blind review.",
  },
};

// The paths of public/script/routes.js. Any other address is a 404.
export const appPaths = [
  "/review-link",
  "/connections",
  "/signin",
  "/",
  "/dashboard",
  "/pr-dashboard",
  "/anonymize/:repoId?",
  "/pull-request-anonymize/:pullRequestId?",
  "/gist-anonymize/:gistId?",
  "/status/:repoId",
  "/conferences",
  "/conference/new",
  "/conference/:conferenceId/edit",
  "/conference/:conferenceId",
  "/faq",
  "/profile",
  "/claim",
  "/pr/:pullRequestId/:path(.*)*",
  "/gist/:gistId/:path(.*)*",
  "/r/:repoId/:path(.*)*",
  "/repository/:repoId/:path(.*)*",
  "/admin/",
  "/admin/performance",
  "/admin/cache",
  "/admin/repositories/:repoId",
  "/admin/repositories",
  "/admin/users",
  "/admin/users/:username",
  "/admin/conferences",
  "/admin/emails",
  "/admin/billing",
  "/admin/queues",
  "/admin/errors",
  "/admin/logs",
];

const appPathPatterns = appPaths.map((path) => {
  const source = path
    .replace(/\/$/, "")
    .replace(/\/:\w+\(\.\*\)\*/g, "(?:/.*)?")
    .replace(/\/:\w+\?/g, "(?:/[^/]+)?")
    .replace(/:\w+/g, "[^/]+");
  return new RegExp(`^${source}/?$`, "i");
});

export function isAppPath(path: string): boolean {
  return appPathPatterns.some((pattern) => pattern.test(path));
}

function publicPath(path: string): string | null {
  const name = path.toLowerCase().replace(/\/+$/, "") || "/";
  return Object.hasOwn(publicPages, name) ? name : null;
}

// Files the public pages are made of, and the files written for crawlers.
const siteFiles =
  /^\/(?:(?:script|css|fonts|imgs|favicon)\/|(?:favicon\.ico|robots\.txt|sitemap\.xml|llms\.txt)$)/;

/**
 * Everything that is not a public page tells search engines to leave it out.
 * They only see this when they may fetch the address, so robots.txt must not
 * block them (see robotsTxt).
 */
export function searchIndexing(req: Request, res: Response, next: NextFunction) {
  if (!publicPath(req.path) && !siteFiles.test(req.path))
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
}

// Search engines that honor noindex. Others, such as crawlers that collect
// training data, have no use for that header and stay out altogether.
const searchEngines = [
  "Googlebot",
  "Bingbot",
  "DuckDuckBot",
  "Applebot",
  "Slurp",
  "YandexBot",
  "Baiduspider",
  "Qwantbot",
  "SeznamBot",
];

export function robotsTxt(hostname: string): string {
  return [
    "# Anonymized content must not appear in search results. Search engines may",
    "# fetch it so that they see its noindex header; blocking them here would",
    "# leave the bare addresses in their index.",
    ...searchEngines.map((name) => `User-agent: ${name}`),
    "Allow: /",
    "",
    "User-agent: *",
    ...["/r/", "/repository/", "/w/", "/pr/", "/gist/", "/api/repo/", "/api/pr/", "/api/gist/"].map(
      (path) => `Disallow: ${path}`
    ),
    "",
    `Sitemap: https://${hostname}/sitemap.xml`,
    "",
  ].join("\n");
}

export function sitemapXml(hostname: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${["/", "/faq"].map((path) => `  <url><loc>https://${escapeHtml(hostname)}${path}</loc></url>`).join("\n")}
</urlset>
`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Fills the head of index.html, and the page itself when its content was
 * rendered by the build. Pages that are not public get a neutral card: a
 * shared link says what the service is and nothing about the content.
 */
export function renderPage(
  template: string,
  path: string,
  hostname: string,
  content = ""
): string {
  const name = publicPath(path);
  const page = name ? publicPages[name] : null;
  const title = page?.title ?? "Anonymous GitHub";
  const description =
    page?.description ??
    "Read-only, anonymized mirrors of repositories, pull requests, and gists for double-blind review.";
  const origin = `https://${hostname}`;
  const meta = (key: string, id: string, value: string) =>
    `<meta ${key}="${id}" content="${escapeHtml(value)}" />`;
  const head = [
    `<title>${escapeHtml(title)}</title>`,
    meta("name", "description", description),
    ...(name
      ? [
          `<link rel="canonical" href="${escapeHtml(origin + name)}" />`,
          meta("property", "og:url", origin + name),
        ]
      : []),
    meta("property", "og:type", "website"),
    meta("property", "og:site_name", "Anonymous GitHub"),
    meta("property", "og:title", title),
    meta("property", "og:description", description),
    meta("property", "og:image", `${origin}/imgs/share.png`),
    meta("property", "og:image:width", "1200"),
    meta("property", "og:image:height", "630"),
    meta("property", "og:image:alt", "Anonymous GitHub. Share the code, not the author."),
    meta("name", "twitter:card", "summary_large_image"),
  ].join("\n    ");
  return template
    .replace(/<title>[^<]*<\/title>/, () => head)
    .replace("<!-- page content -->", () => content);
}

const crawlers =
  /(?<!cu)bot\b|crawl|spider|slurp|bingpreview|facebookexternalhit|headlesschrome|whatsapp|embedly/i;

/** Visits by crawlers and link previews do not count as views. */
export function isCrawler(req: Pick<Request, "headers">): boolean {
  return crawlers.test(req.headers["user-agent"] || "");
}
