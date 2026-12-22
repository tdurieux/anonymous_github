// Dropdown menus and collapsible sections, driven by the same markup and
// classes as Bootstrap 4 (data-toggle, .show, .collapsing) but without its
// JavaScript, jQuery and Popper.
const GAP = 5;
const TOGGLE = '[data-toggle="dropdown"]';
const menuOf = toggle => toggle.parentElement?.querySelector(".dropdown-menu");
const isOff = element => element.disabled || element.classList.contains("disabled");

function openMenu(toggle) {
  const menu = menuOf(toggle);
  if (!menu || isOff(toggle)) return;
  closeMenus();
  toggle.parentElement.classList.add("show");
  menu.classList.add("show");
  toggle.setAttribute("aria-expanded", "true");
  toggle.focus();
  // Menus in the header are placed by CSS; the others stay inside the window.
  if (!toggle.closest(".navbar")) place(toggle, menu);
}

function place(toggle, menu) {
  menu.style.transform = "none";
  const button = toggle.getBoundingClientRect(), box = menu.getBoundingClientRect();
  const width = document.documentElement.clientWidth, height = window.innerHeight;
  const right = menu.classList.contains("dropdown-menu-right");
  const wanted = (right ? button.right - box.width : button.left) + (Number(toggle.dataset.offset) || 0);
  const left = Math.max(GAP, Math.min(wanted, width - box.width - GAP));
  const above = box.bottom + GAP > height && button.top - box.height - GAP > 0;
  const x = Math.round(left - box.left), y = above ? Math.round(button.top - (box.top - button.bottom) - box.bottom) : 0;
  menu.style.transform = x || y ? `translate(${x}px, ${y}px)` : "";
}

// Menus without a toggle, such as search results, are shown by their page.
export function closeMenus() {
  for (const toggle of document.querySelectorAll(`.show > ${TOGGLE}`)) {
    const menu = menuOf(toggle);
    toggle.setAttribute("aria-expanded", "false");
    toggle.parentElement.classList.remove("show");
    menu?.classList.remove("show");
    if (menu) menu.style.transform = "";
  }
}

const running = new WeakMap();
export function setCollapsed(panel, collapsed) {
  if (!panel) return;
  running.get(panel)?.();
  if (panel.classList.contains("show") !== collapsed) return;
  for (const toggle of document.querySelectorAll('[data-toggle="collapse"]')) {
    if ((toggle.dataset.target || toggle.getAttribute("href")) !== "#" + panel.id) continue;
    toggle.classList.toggle("collapsed", collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
  }
  const finish = () => {
    clearTimeout(timer);
    running.delete(panel);
    panel.removeEventListener("transitionend", onEnd);
    panel.classList.remove("collapsing");
    panel.classList.add("collapse");
    panel.classList.toggle("show", !collapsed);
    panel.style.height = "";
  };
  const onEnd = event => { if (event.target === panel) finish(); };
  const from = collapsed ? panel.getBoundingClientRect().height : 0;
  let timer = 0;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return finish();
  panel.style.height = from + "px";
  panel.classList.remove("collapse", "show");
  panel.classList.add("collapsing");
  void panel.offsetHeight; // start the transition from the current height
  panel.style.height = collapsed ? "0" : panel.scrollHeight + "px";
  panel.addEventListener("transitionend", onEnd);
  // Without a transition there is no event to wait for.
  timer = setTimeout(finish, (parseFloat(getComputedStyle(panel).transitionDuration) || 0) * 1000 + 50);
  running.set(panel, finish);
}

function onClick(event) {
  const target = event.target;
  if (!target.closest) return;
  const toggle = target.closest(TOGGLE);
  if (toggle) {
    event.preventDefault();
    return toggle.parentElement.classList.contains("show") ? closeMenus() : openMenu(toggle);
  }
  // Filters stay open while they are being set.
  const menu = target.closest(".dropdown-menu.show");
  if (!(menu && target.closest("input, textarea, label, form"))) closeMenus();
  const opener = target.closest('[data-toggle="collapse"]');
  if (!opener) return;
  const id = (opener.dataset.target || opener.getAttribute("href") || "").slice(1);
  const panel = document.getElementById(id);
  if (!panel) return;
  if (opener.tagName === "A") event.preventDefault();
  setCollapsed(panel, panel.classList.contains("show"));
}

function onKeydown(event) {
  const target = event.target;
  if (!target.closest) return;
  const { key } = event;
  const toggle = target.closest(TOGGLE);
  const menu = target.closest(".dropdown-menu.show") || (toggle && menuOf(toggle));
  if (!menu) return;
  if (key === "Escape") {
    if (!menu.classList.contains("show")) return;
    event.preventDefault();
    event.stopPropagation();
    const opener = menu.parentElement.querySelector(TOGGLE);
    closeMenus();
    opener?.focus();
    return;
  }
  if (key !== "ArrowDown" && key !== "ArrowUp") return;
  if (/^(?:textarea|select)$/i.test(target.tagName) || target.type === "radio") return;
  event.preventDefault();
  if (toggle && !menu.classList.contains("show")) openMenu(toggle);
  const items = [...menu.querySelectorAll(".dropdown-item:not(.disabled):not(:disabled)")]
    .map(item => (item.matches("a, button") ? item : item.querySelector("input"))).filter(item => item && item.getClientRects().length);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
  items[key === "ArrowDown" ? Math.min(at + 1, items.length - 1) : Math.max(at - 1, 0)].focus();
}

export function installDisclosure() {
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKeydown);
  return () => {
    document.removeEventListener("click", onClick);
    document.removeEventListener("keydown", onKeydown);
  };
}
