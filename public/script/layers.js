// The app is served in layers. Every visitor gets the base; the FAQ, the pages
// for authors and reviewers, and the admin area are separate bundles that
// register themselves here. gulpfile.js shares the base's modules with them,
// so state such as the redaction mask exists once.
import { loadLibrary } from "./lazy-assets.js";
import { templates } from "./templates.js";

export const pages = {};
export const admin = {};
const controllersOf = { pages, admin };
const registered = new Set();
let application = null;
export const setApplication = app => { application = app; };

export function registerLayer(name, { templates: added = {}, controllers = {}, components = {}, directives = {} }) {
  Object.assign(templates, added);
  if (controllersOf[name]) Object.assign(controllersOf[name], controllers);
  for (const [key, component] of Object.entries(components)) application.component(key, component);
  for (const [key, directive] of Object.entries(directives)) application.directive(key, directive);
  registered.add(name);
}

// A tab left open across a deployment would mix two versions: the bundle then
// refuses to register, and the page is loaded again in full.
export async function loadLayer(name) {
  // The FAQ is covered by the base stylesheet; the other layers need the full one.
  await Promise.all([!registered.has(name) && loadLibrary(name), name !== "faq" && loadLibrary("styles")]);
  if (!registered.has(name)) return false;
  try { window.sessionStorage.removeItem("app-reload"); } catch { /* storage is off */ }
  return true;
}
