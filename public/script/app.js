// The shell every visitor loads: header, landing page, sign-in and FAQ.
// Pages for authors and reviewers are in pages.js, loaded on demand.
import { readBilling } from "./billing.js";
import { nextTick } from "vue";
import { createTimers, createListeners } from "./state.js";
import { setCollapsed } from "./disclosure.js";
import { installLandingDemo } from "./landing-demo.js";

// The mask comes from /api/options; mainController sets it once loaded.
let redactionMask = "XXXX";
export const setRedactionMask = (mask) => { redactionMask = mask || "XXXX"; };

// Matches the replacements the anonymizer writes: MASK and MASK-<n>.
export const redactionPattern = (mask = redactionMask) => {
  if (!mask) return null;
  const escaped = mask.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped + "(?:-\\d+)?", "g");
};

// Wraps redacted terms under root in <mark class="redaction">, touching text
// nodes only so attributes and URLs stay intact. Mermaid sources are left
// alone (Mermaid parses their text), and so are code blocks Prism will
// rewrite unless root is that highlighted block itself.
export const markRedactionsIn = (root, mask = redactionMask) => {
  const pattern = redactionPattern(mask);
  if (!pattern || !root || !root.textContent.includes(mask)) return;
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const parent = node.parentElement;
    if (!text.includes(mask) || !parent || parent.closest("script, style, mark.redaction, .mermaid")) continue;
    const highlighted = parent.closest('code[class*="language-"]');
    if (highlighted && !highlighted.contains(root)) continue;
    const fragment = doc.createDocumentFragment();
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      fragment.append(text.slice(last, match.index));
      const mark = doc.createElement("mark");
      mark.className = "redaction";
      mark.title = "Redacted by Anonymous GitHub";
      mark.textContent = match[0];
      fragment.append(mark);
      last = match.index + match[0].length;
    }
    fragment.append(text.slice(last));
    node.replaceWith(fragment);
  }
};

export const highlightRedactions = (html, mask = redactionMask) => {
  if (!html || !mask || !html.includes(mask)) return html;
  const doc = new DOMParser().parseFromString("<body>" + html + "</body>", "text/html");
  markRedactionsIn(doc.body, mask);
  return doc.body.innerHTML;
};

function previewTabKeydown(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = [...event.currentTarget.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
  const index = tabs.indexOf(event.currentTarget);
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
    : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[next]?.focus();
  tabs[next]?.click();
}

// Page setup functions run inside Vue effect scopes.
export const mainController = function (state, http, location, timeout) {
      state.previewTabKeydown = previewTabKeydown;
      state.headerCanUpgrade = false;
      state.headerShowSupport = false;
      state.headerBillingPending = new URLSearchParams(window.location.search).get("billing") === "success";
      const updateHeaderBilling = billing => {
        state.headerShowSupport = !(billing?.grants || []).some(g => ["active", "paid", "past_due"].includes(g.status) && new Date(g.until).getTime() > Date.now());
        const subscribed = (billing?.grants || []).some(g => ["author_monthly", "author_annual"].includes(g.planId) && ["active", "paid", "past_due"].includes(g.status) && new Date(g.until).getTime() > Date.now());
        state.headerCanUpgrade = !!billing?.enabled && billing.checkoutEnabled !== false && !subscribed && (billing.plans || []).some(p => ["author_monthly", "author_annual"].includes(p.id));
        state.headerBillingOverdue = !!billing?.enabled && (billing?.grants || []).some(g => ["author_monthly", "author_annual"].includes(g.planId) && ["past_due", "unpaid"].includes(g.status));
        state.headerBillingCSRF = billing?.csrf || "";
      };
      // Shown after sign-in on every page except the profile, which has its own notice.
      state.headerBillingOverdue = false;
      state.headerOverdueBusy = false;
      state.headerOverdueError = "";
      state.headerOverdueDismissed = sessionStorage.getItem("billingOverdueDismissed") === "1";
      state.dismissOverdueBanner = () => { state.headerOverdueDismissed = true; sessionStorage.setItem("billingOverdueDismissed", "1"); };
      state.payOverdueInvoice = async () => {
        if (state.headerOverdueBusy || !state.headerBillingCSRF) return;
        state.headerOverdueBusy = true;
        state.headerOverdueError = "";
        try {
          const res = await http.post("/api/billing/overdue", {}, { headers: { "x-csrf-token": state.headerBillingCSRF } });
          window.location.assign(res.data.url);
        } catch (error) {
          if (error.data?.error === "billing_nothing_due") state.headerBillingOverdue = false;
          else state.headerOverdueError = "The invoice could not be opened. Try again from your profile.";
        } finally { state.headerOverdueBusy = false; }
      };
      state.on("billing:updated", (_, billing) => updateHeaderBilling(billing));
      state.on("billing:pending", (_, pending) => { state.headerBillingPending = pending; });
      state.openHeaderUpgrade = () => {
        if (location.path() === "/profile") state.emit("settings:upgrade");
        else location.url("/profile?upgrade=1");
      };

      // Header fitter: the media queries in style.css (F2) handle the usual
      // widths; this catches what they can't predict (wider fonts, an Upgrade
      // link, long usernames). It adds .nav-fit-1 (extras into the avatar menu),
      // then .nav-fit-2 (tighter gaps) while the expanded bar overflows.
      const headerListen = createListeners();
      const headerTimers = createTimers();
      let headerFitQueued = false;
      const fitHeader = () => {
        headerFitQueued = false;
        const nav = document.querySelector("nav.navbar.navbar-expand-lg");
        if (!nav) return;
        nav.classList.remove("nav-fit-1", "nav-fit-2");
        if (window.innerWidth < 992) return;
        const collapse = nav.querySelector(".navbar-collapse");
        const overflows = () => nav.scrollWidth > nav.clientWidth + 1 || (!!collapse && collapse.scrollWidth > collapse.clientWidth + 1);
        if (overflows()) nav.classList.add("nav-fit-1");
        if (overflows()) nav.classList.add("nav-fit-2");
      };
      const queueHeaderFit = () => {
        if (headerFitQueued) return;
        headerFitQueued = true;
        nextTick(() => headerTimers.timeout(fitHeader, 0));
      };
      headerListen(window, "resize", queueHeaderFit);
      state.on("routeChange", queueHeaderFit);
      state.on("billing:updated", queueHeaderFit);
      if (document.fonts?.ready) document.fonts.ready.then(queueHeaderFit).catch(() => {});

      state.title = "Main";
      state.user = { status: "connection" };
      state.site_options;

      state.toasts = [];

      state.removeToast = function (toast) {
        const index = state.toasts.indexOf(toast);
        if (index === -1) return;
        state.toasts.splice(index, 1);
      };

      // Auto-dismiss toasts after a fixed delay so they don't pile up across
      // navigations (e.g. the "README not found" toast re-fired every time the
      // edit screen was reopened — see #246). Long-running operations that
      // mutate the toast (remove/refresh) will simply disappear once the
      // delay elapses; users can re-check status from the dashboard.
      state.addToast = function (toast) {
        state.toasts.push(toast);
        timeout(function () {
          state.removeToast(toast);
        }, 8000);
        return toast;
      };

      // Anonymized content that signed-out reviewers browse.
      const reviewerRoutes = /^\/(r|repository|pr|gist)\//;
      state.path = location.url();
      state.paths = location.path().substring(1).split("/");
      state.isReviewerRoute = reviewerRoutes.test(location.path());

      state.darkMode = function (on) {
        localStorage.setItem("darkMode", on);
        state.isDarkMode = on;
        // One syntax palette (style.css "R12.6") colours Prism and Ace in both
        // themes; prism.css only supplies layout, so dark mode needs no theme file.
        const lightPrismLink = "/css/prism.css";
        document.body.classList.toggle("dark-mode", !!on);
        if (on) {
          document.querySelector(`link[href='${lightPrismLink}']`)?.remove();
        } else {
          if (!document.querySelector(`link[href='${lightPrismLink}']`)) {
            const link = document.createElement("link");
            link.href = lightPrismLink;
            link.rel = "stylesheet";
            document.head.append(link);
          }
        }
        state.emit("dark-mode", on);
      };

      state.darkMode(localStorage.getItem("darkMode") == "true");

      state.emailPromptOpen = false;
      state.emailPromptAddress = "";
      state.emailPromptBusy = false;
      state.emailPromptError = "";
      let emailPromptFocus;
      state.respondToEmailPrompt = async (action) => {
        if (state.emailPromptBusy) return;
        state.emailPromptBusy = true;
        state.emailPromptError = "";
        try {
          const res = await http.post("/github/connections/email", { action, email: state.emailPromptAddress },
            { headers: { "X-CSRF-Token": state.user.emailPromptCSRF } });
          if (action === "save") state.user.notificationEmail = res.data.notificationEmail;
          state.emailPromptOpen = false;
          state.user.showEmailPrompt = false;
          emailPromptFocus?.focus();
        } catch (error) { state.emailPromptError = error.data?.error || "Unable to save your preference. Please try again."; }
        finally { state.emailPromptBusy = false; }
      };

      function getUser() {
        http.get("/api/user").then(
          (res) => {
            if (res) state.user = res.data;
            queueHeaderFit();
            if (state.user?.username) readBilling(http).then(res => updateHeaderBilling(res.data)).catch(() => {});
            else state.headerShowSupport = true;
            if (state.user?.emailNotificationsEnabled && state.user.showEmailPrompt && !state.user.notificationEmail) {
              emailPromptFocus = document.activeElement;
              state.emailPromptOpen = true;
              timeout(() => {
                const dialog = document.getElementById("email-prompt");
                if (dialog?.showModal) dialog.showModal();
                else dialog?.setAttribute("open", "");
                document.getElementById("email-prompt-address")?.focus();
              }, 0);
            }
          },
          () => {
            state.user = null;
            state.headerShowSupport = true;
          }
        );
      }
      getUser();

      function getOptions() {
        http.get("/api/options").then(
          (res) => {
            if (res) state.site_options = res.data;
            setRedactionMask(res?.data?.ANONYMIZATION_MASK);
            state.emit("site-options");
          },
          () => {
            state.site_options = null;
          }
        );
      }
      getOptions();

      function getMessage() {
        http.get("/api/message").then(
          (res) => {
            if (res) state.generalMessage = res.data;
          },
          () => {
            state.generalMessage = null;
          }
        );
      }
      getMessage();

      function changedUrl(_, current) {
        if (current) {
          state.title = current.title;
        }
        state.path = location.url();
        state.paths = location.path().substring(1).split("/");
        state.isReviewerRoute = reviewerRoutes.test(location.path());
      }

      state.on("routeChange", changedUrl);
      state.on("routeUpdate", changedUrl);
    };

export const faqController = function (state, http) {
      const listen = createListeners();
      const timers = createTimers();
      // Search: filter the static answers in place. Every word must appear in the question or its answer.
      // Matching answers are shown open while searching; categories without a match are hidden.
      state.faqQuery = "";
      state.faqResults = 0;
      const normalize = (text) => (text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
      state.filterFaq = () => {
        const words = normalize(state.faqQuery).trim().split(" ").filter(Boolean);
        let count = 0;
        document.querySelectorAll(".faq-section .panel-group").forEach((group) => {
          let groupCount = 0;
          group.querySelectorAll(":scope > .panel").forEach((panel) => {
            const text = panel.dataset.faqText || (panel.dataset.faqText = normalize(panel.textContent));
            const match = words.every((w) => text.includes(w));
            panel.classList.toggle("faq-hit", words.length > 0 && match);
            panel.hidden = words.length > 0 && !match;
            if (match) groupCount++;
          });
          const hide = words.length > 0 && groupCount === 0;
          group.hidden = hide;
          const head = group.previousElementSibling;
          if (head?.classList.contains("faq-cat")) head.hidden = hide;
          count += groupCount;
        });
        state.faqResults = words.length ? count : 0;
      };
      state.clearFaqSearch = () => {
        state.faqQuery = "";
        state.filterFaq();
        document.getElementById("faq-search-input")?.focus();
      };
      const revealAnswer = () => {
        const id = window.location.hash.slice(1);
        const answer = document.getElementById(id);
        if (!answer?.classList.contains("panel-collapse")) return;
        setCollapsed(answer, false);
        const heading = document.getElementById(answer.getAttribute("aria-labelledby"));
        heading?.setAttribute("tabindex", "-1");
        heading?.focus({ preventScroll: true });
        heading?.scrollIntoView?.({ block: "start" });
      };
      // Router fragments do not emit hashchange, and answers mount after navigation.
      state.on("routeUpdate", () => timers.timeout(revealAnswer, 0));
      listen(window, "hashchange", revealAnswer);
      timers.timeout(revealAnswer, 0);
    };

export const homeController = function (state, http, location, window, timeout) {
      if (state.user && !state.user.status) {
        location.url("/dashboard");
      }
      state.watch("user.status", () => {
        if (state.user && !state.user.status) {
          location.url("/dashboard");
        }
      });

      // "What you get": one screenshot, three tabs. The selected key drives
      // both the expanded description and the visible panel.
      state.features = [
        {
          key: "anonymize",
          num: "01",
          eyebrow: "Anonymize",
          title: "Double-anonymous,",
          accent: "your rules.",
          text:
            "Choose what reviewers may see: links, images, PDFs, notebooks, GitHub Pages. Add your own terms, with regex if you need it, and pick the expiration date.",
          cta: "Start an anonymization",
          href: "/anonymize",
          url: "anonymous.4open.science/anonymize",
          img: "/imgs/anonymize.png",
          alt: "The anonymize form: source repository, terms to redact, options and a live README preview",
        },
        {
          key: "review",
          num: "02",
          eyebrow: "Review",
          title: "Reviewers browse",
          accent: "the real thing.",
          text:
            "Highlighted source code, rendered PDFs, images, and notebooks, in a familiar file explorer. GitHub Pages is also supported.",
          cta: "Open the example",
          href: "https://anonymous.4open.science/r/840c8c57-3c32-451e-bf12-0e20be300389/",
          target: "_self",
          url: "anonymous.4open.science/r/840c8c57-…",
          img: "/imgs/explorer.png",
          alt: "The repository explorer with a file tree and a rendered README",
        },
        {
          key: "manage",
          num: "03",
          eyebrow: "Manage",
          title: "One dashboard,",
          accent: "until the decision.",
          text:
            "Monitor views, edit configuration, remove or update your repository. Program chairs can group submissions under a conference with one shared expiry.",
          cta: "Open the dashboard",
          href: "/dashboard",
          needsUser: true,
          url: "anonymous.4open.science/dashboard",
          img: "/imgs/dashboard.png",
          alt: "The dashboard listing anonymized repositories with status, views and expiry",
        },
      ];
      state.feature = state.features[0].key;
      state.selectFeature = function (key) {
        state.feature = key;
      };
      // Signed-out visitors cannot open the dashboard; send them to sign in.
      state.featureHref = function (f) {
        return f.needsUser && !state.user ? "/signin" : f.href;
      };
      state.featureTarget = function (f) {
        return f.needsUser && !state.user ? "_self" : f.target || undefined;
      };
      state.featureKeydown = function ($event, index) {
        const step = {
          ArrowDown: 1,
          ArrowRight: 1,
          ArrowUp: -1,
          ArrowLeft: -1,
          Home: "first",
          End: "last",
        }[$event.key];
        if (step === undefined) return;
        $event.preventDefault();
        const n = state.features.length;
        const next =
          step === "first" ? 0 : step === "last" ? n - 1 : (index + step + n) % n;
        state.feature = state.features[next].key;
        timeout(() => {
          const el = window.document.getElementById("feature-tab-" + state.feature);
          if (el) el.focus();
        });
      };

      // The before/after stage: the divider plays its intro in CSS until the visitor takes over.
      state.split = 42;
      state.splitTouched = false;
      state.splitSweeping = false;
      installLandingDemo(state, window, { timeout });

      state.cards = [
        { key: "repositories", total: 0, label: "repositories" },
        { key: "users", total: 0, label: "researchers" },
        { key: "pageViews", total: 0, label: "page views" },
        { key: "pullRequests", total: 0, label: "pull requests" },
      ];
      // True once stats have loaded and every total is zero (fresh or beta deployments).
      state.statsEmpty = () => !!state.stat && state.cards.every((c) => !c.total);
      function getStat() {
        http.get("/api/stat/").then((res) => {
          state.stat = res.data;
          state.cards[0].total = res.data.nbRepositories;
          state.cards[1].total = res.data.nbUsers;
          state.cards[2].total = res.data.nbPageViews;
          state.cards[3].total = res.data.nbPullRequests;
        }).catch(() => {
          // Leave the placeholders in place rather than showing zeros.
        });
      }
      getStat();

      function buildSeriesView(series) {
        const view = {
          series: series,
          bars: [],
          viewW: 100,
          deltaToday: 0,
          pctChange: 0,
          pctAbs: 0,
          isUp: true,
        };
        if (!series || series.length < 2) return view;
        // Bars represent the *daily increment* (today - yesterday), not the
        // cumulative total. The big number above the chart shows the total.
        const deltas = new Array(series.length - 1);
        for (let i = 1; i < series.length; i++) {
          deltas[i - 1] = series[i] - series[i - 1];
        }
        const n = deltas.length;
        const max = Math.max.apply(null, deltas);
        const min = Math.min.apply(null, deltas);
        // Anchor scale to zero so visually small days look small even when all
        // deltas are positive; only fall back to min when there are negatives.
        const base = Math.min(0, min);
        const range = max - base || 1;
        view.viewW = n * 2;
        view.bars = new Array(n);
        for (let i = 0; i < n; i++) {
          const norm = (deltas[i] - base) / range;
          const h = Math.max(1.5, norm * 34);
          view.bars[i] = {
            x: (i * 2 + 0.25).toFixed(2),
            y: (36 - h).toFixed(2),
            w: "1.5",
            h: h.toFixed(2),
          };
        }
        view.deltaToday = deltas[n - 1];
        if (n >= 2) {
          const prior = deltas[n - 2];
          if (prior) {
            view.pctChange = ((view.deltaToday - prior) / prior) * 100;
          }
        }
        view.pctAbs = Math.round(Math.abs(view.pctChange));
        view.isUp = view.pctChange >= 0;
        return view;
      }

      state.history = {
        repositories: buildSeriesView([]),
        users: buildSeriesView([]),
        pageViews: buildSeriesView([]),
        pullRequests: buildSeriesView([]),
      };
      http.get("/api/stat/history?days=60").then((res) => {
        const rows = res.data || [];
        state.history = {
          repositories: buildSeriesView(rows.map((r) => r.nbRepositories || 0)),
          users: buildSeriesView(rows.map((r) => r.nbUsers || 0)),
          pageViews: buildSeriesView(rows.map((r) => r.nbPageViews || 0)),
          pullRequests: buildSeriesView(rows.map((r) => r.nbPullRequests || 0)),
        };
      }).catch(() => {});
    };

export const signinController = function (state, http) {
  state.accountRecovery = false;
  // A repository chosen in the landing page demo continues in the form after sign-in.
  state.signinHref = (path) => {
    try { if (JSON.parse(window.sessionStorage.getItem("github-access-draft") || "null")?.addTerms) return path + "?returnTo=%2Fanonymize"; } catch { /* no saved choice */ }
    return path;
  };
  http.get("/github/account-recovery").then(res => { state.accountRecovery = res.data.required; }).catch(() => {});
};
