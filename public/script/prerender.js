// Run by gulpfile.js, not by the browser: the public pages as a signed-out
// visitor first sees them, so that they can be read without JavaScript.
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import * as home from "./app.js";
import * as formatters from "./formatters.js";
import { createPageState } from "./state.js";
import { templates } from "./templates.js";
import { render as faqTemplate } from "../partials/faq.htm";
import { render as iconsTemplate } from "../partials/icons.htm";

const pages = {
  home: { path: "/", template: templates["partials/home.htm"], setup: state => home.homeController(state, http, location, window, () => {}) },
  faq: { path: "/faq", template: faqTemplate, setup: state => home.faqController(state, http) },
};
// Requests never settle: the page keeps its placeholders.
const http = { get: () => new Promise(() => {}) };
const location = { url() {} };

export async function prerender(name) {
  const page = pages[name];
  const app = createSSRApp({
    setup() {
      const root = createPageState();
      Object.assign(root, { fmt: formatters, user: null, toasts: [], path: page.path, isDarkMode: false, isReviewerRoute: false, headerShowSupport: true, safeUrl: value => value, sanitize: value => value });
      const state = createPageState(root);
      page.setup(state);
      return () => h("div", { "data-prerendered": "", class: "d-flex flex-column" }, [
        iconsTemplate(root, []),
        h("header", { class: "app-header is-contained" }, templates["partials/header.htm"](root, [])),
        h("main", { class: "app-view align-items-stretch w-100" }, [page.template(state, [])]),
      ]);
    },
  });
  app.component("PartialView", { props: ["name", "state"], setup: props => () => templates[props.name](props.state, []) });
  for (const directive of ["field", "form", "paper-scrollspy"]) app.directive(directive, {});
  return (await renderToString(app)).replace(/<!--[\s\S]*?-->/g, "");
}
