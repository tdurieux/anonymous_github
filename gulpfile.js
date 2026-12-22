const { src, dest } = require("vinyl-fs");
const uglify = require("gulp-uglify");
const concat = require("gulp-concat");
const order = require("ordered-read-streams");
const { pipeline, Transform } = require("node:stream");
const cleanCss = require("gulp-clean-css");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");
const { compileTemplate, compileStyle } = require("vue/compiler-sfc");
const { Script } = require("node:vm");
const { promisify } = require("node:util");

const coreJsFiles = [
  "public/script/external/purify.min.js",
  "public/script/utils.js",
];

const markdownFiles = [
  "public/script/markdown-entry.js",
];
const pdfFiles = ["public/script/external/pdf.js"];
const highlightFiles = ["public/script/external/prism.min.js"];
// notebook.js picks up both libraries from the page when it starts.
const notebookFiles = [
  "public/script/external/marked.min.js",
  "public/script/external/ansi_up.min.js",
  "public/script/external/notebook.min.js",
];
const orgFiles = ["public/script/external/org.js"];
const editorFiles = ["public/script/external/ace/ace.js"];
const lazyGroups = { highlight: highlightFiles, markdown: markdownFiles, pdf: pdfFiles, notebook: notebookFiles, org: orgFiles, editor: editorFiles };

// Parts of the app that are only loaded by the routes that need them. See
// public/script/layers.js.
const appLayers = ["faq", "pages", "admin"];

const mermaidFiles = [
  "public/script/external/mermaid.min.js",
];

const cssFiles = [
  "public/css/fonts.css",
  "public/css/bootstrap.min.css",
  "public/css/font-awesome.min.css",
  "public/css/notebook.css",
  "public/css/katex.min.css",
  "public/css/mermaid.css",
  "public/css/github-markdown.min.css",
  "public/css/style.css",
  "public/css/admin.css",
  "public/css/landing.css",
];

// Libraries we use a small part of: the build keeps only the rules whose class
// names appear in the app or the server.
const partlyUsedCss = ["public/css/bootstrap.min.css", "public/css/font-awesome.min.css"];

function hashFile(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash("md5").update(content).digest("hex").slice(0, 10);
}

// Read each asset in its declared order
// so libraries precede their plugins and application code, and CSS keeps its cascade.
function orderedSrc(files) {
  return order(files.map(assetSrc));
}

function assetSrc(file) {
  return src(path.basename(file), { cwd: path.dirname(file) });
}

function buildCoreJs(cb) {
  pipeline(orderedSrc(coreJsFiles), concat("core.min.js"), uglify(), dest("public/script"), cb);
}

async function buildVendorJs() {
  const lazyAssets = { styles: `/css/all.${hashFile("public/css/all.min.css")}.min.css` };
  await Promise.all(Object.entries(lazyGroups).map(async ([name, files]) => {
    if (name === "markdown") {
      await esbuild.build({ entryPoints: files, bundle: true, format: "iife", minify: true,
        target: "es2020", supported: { "template-literal": false }, outfile: "public/script/markdown.min.js" });
      lazyAssets[name] = `/script/${name}.${hashFile(`public/script/${name}.min.js`)}.min.js`;
      return;
    }
    // PDF.js is already minified upstream. Re-minifying it breaks rendering
    // for documents such as #857, even though page.render() resolves.
    if (name === "pdf") {
      for (const file of files) new Script(fs.readFileSync(file, "utf8"), { filename: file });
    }
    const transforms = name === "pdf" ? [] : [uglify()];
    await promisify(pipeline)(orderedSrc(files), concat(`${name}.min.js`), ...transforms, dest("public/script"));
    lazyAssets[name] = `/script/${name}.${hashFile(`public/script/${name}.min.js`)}.min.js`;
  }));
  buildBaseCss(await buildApp(lazyAssets));
}

const vueTemplates = { name: "vue-templates", setup(build) {
  build.onLoad({ filter: /\.htm$/ }, async ({ path }) => {
    const { code, errors } = compileTemplate({
      source: fs.readFileSync(path, "utf8"), filename: path, id: "anonymous",
      compilerOptions: { nodeTransforms: [node => {
        if (node.type === 1 && node.props.some(prop => prop.type === 7 && ["text", "html"].includes(prop.name))) node.children = [];
      }] },
    });
    if (errors.length) throw errors[0];
    return { contents: code, loader: "js" };
  });
} };
const sourceOf = async file => (file.endsWith(".htm")
  ? compileTemplate({ source: fs.readFileSync(file, "utf8"), filename: file, id: "anonymous" }).code
  : fs.readFileSync(file, "utf8"));

// The base bundle (vendor.min.js) publishes the modules it contains; a layer
// takes those from the base instead of bundling a second copy, so Vue and the
// app's own state exist once.
async function buildApp(lazyAssets) {
  const options = {
    bundle: true, write: false, format: "iife", minify: true, target: "es2020",
    plugins: [vueTemplates],
  };
  const define = { __ACE_MODES__: JSON.stringify(fs.readdirSync("public/script/external/ace").filter(file => /^mode-[a-z0-9_]+\.js$/.test(file)).map(file => file.slice(5, -3))), "process.env.NODE_ENV": JSON.stringify("production"), __VUE_OPTIONS_API__: "true", __VUE_PROD_DEVTOOLS__: "false", __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false" };
  const base = "public/script/main.js";
  const probe = await esbuild.build({ ...options, entryPoints: [base], metafile: true, define: { ...define, __LAZY_ASSETS__: "{}" } });
  const inBase = new Set(Object.entries(Object.values(probe.metafile.outputs)[0].inputs)
    .filter(([, { bytesInOutput }]) => bytesInOutput > 0).map(([file]) => file));

  // Module name -> exports that some layer imports from the base.
  const published = new Map();
  const borrowed = { name: "borrow-from-base", setup(build) {
    build.onResolve({ filter: /.*/ }, async args => {
      if (args.pluginData === "resolving" || args.kind !== "import-statement") return;
      let name = ["vue", "vue-router"].includes(args.path) ? args.path : null;
      if (!name) {
        const found = await build.resolve(args.path, { resolveDir: args.resolveDir, importer: args.importer, kind: args.kind, pluginData: "resolving" });
        const file = path.relative(process.cwd(), found.path).split(path.sep).join("/");
        if (found.errors.length || !inBase.has(file) || file.includes("node_modules/")) return found;
        name = file;
      }
      if (!published.has(name)) published.set(name, new Set());
      const quoted = args.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const imports = [...(await sourceOf(args.importer)).matchAll(new RegExp(`import\\s*(?:(\\w+)|\\{([^}]*)\\})\\s*from\\s*["']${quoted}["']`, "g"))];
      if (!imports.length) throw new Error(`${args.importer}: import names from ${args.path} explicitly; it is part of the base bundle.`);
      for (const [, whole, names] of imports) {
        for (const item of whole ? ["default"] : names.split(",").map(part => part.trim().split(/\s+as\s+/)[0]).filter(Boolean)) published.get(name).add(item);
      }
      return { path: name, namespace: "base" };
    });
    build.onLoad({ filter: /.*/, namespace: "base" }, ({ path: name }) => ({ contents: `module.exports = globalThis.anonymousBase[${JSON.stringify(name)}];`, loader: "js" }));
  } };
  const layers = {};
  const baseFiles = new Set(inBase);
  for (const layer of appLayers.filter(name => fs.existsSync(`public/script/layer-${name}.js`))) {
    const built = await esbuild.build({ ...options, plugins: [borrowed, vueTemplates], entryPoints: [`public/script/layer-${layer}.js`], define, metafile: true });
    if (layer === "faq") Object.keys(built.metafile.inputs).filter(file => !file.startsWith("base:")).forEach(file => baseFiles.add(file));
    layers[layer] = built.outputFiles[0].text;
  }

  // A layer only starts on the base it was built with: hashed URLs always
  // serve the newest file, so an old tab could otherwise mix two versions.
  const id = crypto.createHash("md5").update([probe.outputFiles[0].text, ...Object.values(layers)].join("\n")).digest("hex").slice(0, 10);
  for (const [layer, code] of Object.entries(layers)) {
    fs.writeFileSync(`public/script/${layer}.min.js`, `if(globalThis.anonymousBase&&globalThis.anonymousBase.id===${JSON.stringify(id)}){${code}}\n`);
    lazyAssets[layer] = `/script/${layer}.${hashFile(`public/script/${layer}.min.js`)}.min.js`;
  }
  const modules = [...published].sort(([a], [b]) => (a < b ? -1 : 1));
  const from = name => JSON.stringify(name.startsWith("vue") ? name : "./" + name);
  const entry = [
    ...modules.map(([name, names], i) => `import { ${[...names].sort().map(item => `${item} as m${i}_${item}`).join(", ")} } from ${from(name)};`),
    `import "./${base}";`,
    ...(modules.length ? [`globalThis.anonymousBase = { id: ${JSON.stringify(id)}, ${modules.map(([name, names], i) => `${JSON.stringify(name)}: { __esModule: true, ${[...names].sort().map(item => `${JSON.stringify(item)}: m${i}_${item}`).join(", ")} }`).join(", ")} };`] : []),
  ].join("\n");
  const app = await esbuild.build({ ...options, stdin: { contents: entry, resolveDir: process.cwd(), sourcefile: "base-entry.js" }, define: { ...define, __LAZY_ASSETS__: JSON.stringify(lazyAssets) } });
  fs.writeFileSync("public/script/vendor.min.js", app.outputFiles[0].text);
  return [...baseFiles].filter(file => !file.includes("node_modules/") && fs.existsSync(file));
}

// Writes the front page and the FAQ as HTML for src/server/index.ts to send.
async function prerenderPages() {
  if (!fs.existsSync("public/script/prerender.js")) return;
  const built = await esbuild.build({
    entryPoints: ["public/script/prerender.js"], bundle: true, write: false, format: "cjs", platform: "node", target: "node20", external: ["vue", "vue/server-renderer"],
    plugins: [vueTemplates], logLevel: "error",
    define: { __LAZY_ASSETS__: "{}", __ACE_MODES__: "[]", "process.env.NODE_ENV": JSON.stringify("production"), __VUE_OPTIONS_API__: "true", __VUE_PROD_DEVTOOLS__: "false", __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false" },
  });
  const bundle = { exports: {} };
  const listeners = { addEventListener() {}, removeEventListener() {} };
  new Function("require", "module", "exports", "window", "document", built.outputFiles[0].text)(
    require, bundle, bundle.exports, { ...listeners, location: { hash: "", search: "", pathname: "/" } }, { ...listeners, getElementById: () => null });
  fs.mkdirSync("public/rendered", { recursive: true });
  for (const name of ["home", "faq"]) fs.writeFileSync(`public/rendered/${name}.html`, `${await bundle.exports.prerender(name)}\n`);
}

function buildMermaidJs(cb) {
  pipeline(orderedSrc(mermaidFiles), concat("mermaid.min.js"), dest("public/script"), cb);
}

// Every word in the given files that could be a class name. A word that ends or
// starts with a dash ("quota-" + level) stands for any name built from it.
function classNamesIn(files) {
  const words = new Set();
  for (const file of files) for (const [word] of fs.readFileSync(file, "utf8").matchAll(/[A-Za-z0-9_-]+/g)) words.add(word);
  const prefixes = [...words].filter(word => /^[A-Za-z][\w-]*-$/.test(word));
  const suffixes = [...words].filter(word => /^-[A-Za-z][\w-]*$/.test(word));
  return name => words.has(name) || prefixes.some(part => name.startsWith(part)) || suffixes.some(part => name.endsWith(part));
}

const splitSelectors = text => {
  const parts = [""];
  let depth = 0;
  for (const char of text) {
    if ("([".includes(char)) depth++;
    if (")]".includes(char)) depth--;
    if (char === "," && !depth) parts.push(""); else parts[parts.length - 1] += char;
  }
  return parts;
};

// Whether an element could match, given the class names and ids in use.
function canMatch(selector, isUsed) {
  let rest = selector.replace(/\[[^\]]*\]/g, "");
  // Read functional pseudo-classes from the inside out. Only :is() and
  // :where() restrict the match; :not() and :has() are left alone.
  for (let group; (group = /:([\w-]+)\(([^()]*)\)/.exec(rest));) {
    const impossible = ["is", "where"].includes(group[1]) && !group[2].split(",").some(part => canMatch(part, isUsed));
    // Inside :not() or :has() an impossible branch says nothing about the element.
    const open = rest.slice(0, group.index).match(/:(?:not|has)\((?!.*\))/);
    if (impossible && !open) return false;
    rest = rest.slice(0, group.index) + rest.slice(group.index + group[0].length);
  }
  return [...rest.matchAll(/[.#](-?[A-Za-z_][\w-]*)/g)].every(([, name]) => isUsed(name));
}

function pruneCss(source, filename, isUsed) {
  const prune = { postcssPlugin: "prune", OnceExit(root) {
    root.walkRules(rule => {
      if (/keyframes$/.test(rule.parent.name || "")) return;
      const selectors = splitSelectors(rule.selector);
      const kept = selectors.filter(selector => canMatch(selector, isUsed));
      if (!kept.length) rule.remove();
      else if (kept.length < selectors.length) rule.selector = kept.join(",");
    });
    const values = [];
    root.walkDecls(decl => { if (decl.parent.name !== "font-face") values.push(decl.value); });
    const used = values.join(" ");
    root.walkAtRules(rule => {
      if (/keyframes$/.test(rule.name) && !used.includes(rule.params)) rule.remove();
      if (rule.name === "font-face") {
        const family = rule.nodes.find(node => node.prop === "font-family");
        if (family && !used.includes(family.value.replace(/["']/g, ""))) rule.remove();
      }
    });
    for (let empty = true; empty;) {
      empty = false;
      root.walkAtRules(rule => { if (rule.nodes && !rule.nodes.length) { rule.remove(); empty = true; } });
    }
  } };
  const { code, errors } = compileStyle({ source, filename, id: "anonymous", postcssPlugins: [prune] });
  if (errors.length) throw errors[0];
  return code;
}

function filesIn(directory, pattern) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true }).map(file => path.join(directory, file)).filter(file => pattern.test(file));
}

// all.min.css styles the whole app; the pages and admin layers load it.
async function buildCss() {
  const isUsed = classNamesIn([
    ...filesIn("public/partials", /\.htm$/), ...filesIn("src", /\.ts$/),
    ...filesIn("public/script", /^public.script.[^/\\]+\.js$/).filter(file => !file.endsWith(".min.js")),
    ...notebookFiles, ...["public/index.html"].filter(file => fs.existsSync(file)),
  ]);
  const prune = new Transform({ objectMode: true, transform(file, _, done) {
    const name = path.relative(process.cwd(), file.path).split(path.sep).join("/");
    if (partlyUsedCss.includes(name)) file.contents = Buffer.from(pruneCss(file.contents.toString(), name, isUsed));
    done(null, file);
  } });
  await promisify(pipeline)(orderedSrc(cssFiles), prune, concat("all.min.css"), cleanCss(), dest("public/css"));
}

// base.min.css is all.min.css without the rules that cannot match anything in
// the base bundle or the FAQ. Same rules, same order: adding the full sheet
// later changes nothing on screen.
function buildBaseCss(baseFiles) {
  const isUsed = classNamesIn([...baseFiles, ...coreJsFiles.filter(file => !file.includes("/external/")), ...["public/index.html"].filter(file => fs.existsSync(file))]);
  fs.writeFileSync("public/css/base.min.css", pruneCss(fs.readFileSync("public/css/all.min.css", "utf8"), "all.min.css", isUsed));
}

function writeManifest(cb) {
  const files = {
    "core.min.js": "public/script/core.min.js",
    "vendor.min.js": "public/script/vendor.min.js",
    "mermaid.min.js": "public/script/mermaid.min.js",
    "base.min.css": "public/css/base.min.css",
    "all.min.css": "public/css/all.min.css",
  };
  for (const name of [...Object.keys(lazyGroups), ...appLayers].filter(name => fs.existsSync(`public/script/${name}.min.js`))) files[`${name}.min.js`] = `public/script/${name}.min.js`;
  const manifest = {};
  for (const [key, filePath] of Object.entries(files)) {
    const hash = hashFile(filePath);
    // Insert hash before the compound extension: core.min.js → core.HASH.min.js
    const firstDot = key.indexOf(".");
    const base = key.slice(0, firstDot);
    const ext = key.slice(firstDot);
    manifest[key] = `${base}.${hash}${ext}`;
  }
  fs.writeFileSync(
    "public/asset-manifest.json",
    JSON.stringify(manifest, null, 2)
  );
  cb();
}

async function buildAssets() {
  await buildCss();
  await Promise.all([
    promisify(buildCoreJs)(), buildVendorJs(), prerenderPages(),
    promisify(buildMermaidJs)(),
  ]);
  await promisify(writeManifest)();
}

exports.default = cb => buildAssets().then(() => cb(), cb);

if (require.main === module) {
  exports.default(error => {
    if (error) {
      console.error(error);
      process.exitCode = 1;
    }
  });
}
