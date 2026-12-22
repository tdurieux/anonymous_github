const pending = new Map();
// Generated from the completed library bundles, so deployments invalidate caches.
const assets = __LAZY_ASSETS__;
export function loadLibrary(name) {
  if (!pending.has(name)) {
    const isStyle = assets[name].endsWith(".css");
    const element = document.createElement(isStyle ? "link" : "script");
    if (isStyle) { element.rel = "stylesheet"; element.href = assets[name]; } else element.src = assets[name];
    const promise = new Promise((resolve, reject) => {
      element.onload = resolve;
      element.onerror = () => {
        pending.delete(name);
        element.remove();
        reject(new Error(`Unable to load ${name}. Please retry.`));
      };
    });
    pending.set(name, promise);
    // The full stylesheet goes right after the base one, before any sheet a page
    // adds itself (such as a code theme), so those keep the last word.
    const base = isStyle && document.querySelector('link[rel="stylesheet"][href^="/css/base."]');
    if (base) base.after(element); else document.head.appendChild(element);
  }
  return pending.get(name);
}
export async function loadEditor() {
  await loadLibrary("editor");
  ace.config.set("basePath", "/script/external/ace/");
}
