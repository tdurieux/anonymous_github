import { h, ref, computed } from "vue";
import { number as formatNumber, duration } from "./formatters.js";

// The one chart of the admin pages: stacked bars or a line over time, with one
// value axis, the same grid, date labels, tooltip and keyboard behaviour everywhere.
//   rows:   [{ label, tick, values: { key: number|null }, tips?: { key: text }, notes?: [text], missing? }]
//   series: [{ key, label, tone }]   tone: 1 | 2 | 3 | good | warn | bad

/** Round value-axis ticks from `min` to at least `max`: three to five of them, whole numbers for counts. */
export function chartTicks(max, { min = 0, unit = "count" } = {}) {
  const span = Math.max(max - min, unit === "count" ? 1 : 0.001);
  const steps = [];
  if (unit === "duration" && span >= 60000) steps.push(...[0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 360, 720, 1440].map(m => m * 60000));
  for (let p = Math.floor(Math.log10(span)) - 2; p <= Math.log10(span) + 2; p++) steps.push(...[1, 2, 2.5, 5].map(m => m * 10 ** p));
  for (const step of steps.sort((a, b) => a - b)) {
    if (unit === "count" && !Number.isInteger(step)) continue;
    const from = Math.floor(min / step) * step;
    const count = Math.ceil((max - from) / step - 1e-9);
    if (count <= 4) return Array.from({ length: Math.max(count, 1) + 1 }, (_, i) => +(from + i * step).toPrecision(12));
  }
  return [min, max];
}

/** Indexes of the date labels: at most `max`, evenly spread, both ends included. */
export function tickIndexes(count, max = 5) {
  // Even steps counted back from the newest row, so labels are always equally far apart.
  const step = Math.max(1, Math.ceil((count - 1) / (max - 1)));
  const out = [];
  for (let i = count - 1; i >= 0; i -= step) out.unshift(i);
  return out;
}

const compact = value => value >= 1e6 ? +(value / 1e6).toFixed(1) + "M" : value >= 10000 ? +(value / 1000).toFixed(1) + "K" : formatNumber(value);

export const AdminChart = {
  props: {
    title: String, summary: String, empty: String,
    rows: { type: Array, default: () => [] },
    series: { type: Array, required: true },
    type: { type: String, default: "bar" },
    unit: { type: String, default: "count" },
    height: { type: Number, default: 160 },
    fromZero: { type: Boolean, default: true },
    ticks: { type: Number, default: 4 },
  },
  setup(props) {
    const active = ref(-1);
    const format = value => value == null ? "—" : props.unit === "duration" ? duration(value) : formatNumber(value);
    const total = row => props.series.reduce((sum, s) => sum + (row.values?.[s.key] || 0), 0);
    const axis = computed(() => {
      const values = props.type === "line"
        ? props.rows.flatMap(row => row.missing ? [] : props.series.map(s => row.values?.[s.key]).filter(v => v != null))
        : props.rows.map(total);
      const ticks = chartTicks(Math.max(0, ...values), { unit: props.unit, min: props.fromZero || !values.length ? 0 : Math.min(...values) });
      return { ticks, lo: ticks[0], hi: ticks.at(-1) };
    });
    const pct = value => (value - axis.value.lo) / (axis.value.hi - axis.value.lo) * 100;
    const centre = i => (i + 0.5) / props.rows.length * 100;
    const linePath = key => {
      let d = "", open = false;
      props.rows.forEach((row, i) => {
        const value = row.missing ? null : row.values?.[key];
        if (value == null) { open = false; return; }
        const at = `${i + 0.5} ${(100 - pct(value)).toFixed(2)}`;
        // A lone point still shows: a zero-length segment with round caps is a dot.
        d += open ? ` L${at}` : `${d ? " " : ""}M${at} h0`;
        open = true;
      });
      return d;
    };
    const point = event => {
      const box = event.currentTarget.getBoundingClientRect();
      if (box.width) active.value = Math.min(props.rows.length - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * props.rows.length)));
    };
    const key = event => {
      const last = props.rows.length - 1, at = active.value < 0 ? last : active.value;
      const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: last }[event.key];
      if (event.key === "Escape") active.value = -1;
      if (next === undefined) return;
      event.preventDefault();
      active.value = Math.min(last, Math.max(0, next));
    };
    const describe = row => row.missing ? "no data" : props.series.map(s => `${s.label} ${row.tips?.[s.key] ?? format(row.values?.[s.key])}`).concat(row.notes || []).join(", ");
    const tooltip = () => {
      const row = props.rows[active.value];
      if (!row) return null;
      const x = centre(active.value);
      return h("div", { class: ["achart-tip", { "is-left": x > 55 }], style: { left: x + "%" }, role: "status" }, [
        h("strong", row.label),
        row.missing ? h("span", { class: "achart-tip-note" }, "No data") : h("dl", props.series.map(s => h("div", [
          h("dt", [h("i", { class: ["achart-key", `tone-${s.tone || 1}`] }), s.label]), h("dd", row.tips?.[s.key] ?? format(row.values?.[s.key])),
        ]))),
        ...(row.missing ? [] : row.notes || []).map(note => h("span", { class: "achart-tip-note" }, note)),
      ]);
    };
    return () => {
      const { rows, series } = props;
      const hasData = rows.some(row => !row.missing && series.some(s => row.values?.[s.key] != null && (props.type === "line" || row.values[s.key] > 0)));
      const last = rows.length - 1;
      return h("figure", { class: ["achart", `is-${props.type}`] }, [
        props.title || props.summary ? h("figcaption", { class: "achart-head" }, [h("span", { class: "achart-title" }, props.title), props.summary ? h("span", { class: "achart-summary" }, props.summary) : null]) : null,
        series.length > 1 ? h("ul", { class: "achart-legend" }, series.map(s => h("li", { key: s.key }, [h("i", { class: ["achart-key", `tone-${s.tone || 1}`] }), s.label, s.note ? h("span", s.note) : null]))) : null,
        h("div", { class: "achart-body", style: { "--achart-h": props.height + "px" } }, [
          h("div", { class: "achart-y", "aria-hidden": "true" }, axis.value.ticks.map(t => h("span", { key: t, style: { bottom: pct(t) + "%" } }, props.unit === "duration" ? duration(t) : compact(t)))),
          h("div", {
            class: ["achart-plot", { "is-dense": rows.length > 45 }], tabindex: hasData ? 0 : null, role: "group", "aria-label": `${props.title || "Chart"}. Use the arrow keys to read each point.`,
            onPointermove: hasData ? point : null, onPointerdown: hasData ? point : null, onPointerleave: () => { active.value = -1; }, onKeydown: hasData ? key : null, onBlur: () => { active.value = -1; },
          }, [
            ...axis.value.ticks.map(t => h("span", { key: "g" + t, class: ["achart-grid", { "is-base": t === axis.value.lo }], style: { bottom: pct(t) + "%" } })),
            active.value >= 0 ? h("span", { class: "achart-cursor", style: { left: active.value / rows.length * 100 + "%", width: 100 / rows.length + "%" } }) : null,
            props.type === "bar"
              ? rows.map((row, i) => h("span", { key: i, class: ["achart-col", { "is-missing": row.missing }] }, [
                row.missing || !total(row) ? null : h("span", { class: "achart-stack", style: { height: pct(total(row)) + "%" } },
                  series.filter(s => row.values?.[s.key]).map(s => h("i", { key: s.key, class: `tone-${s.tone || 1}`, style: { flexGrow: row.values[s.key] } })))]))
              : [h("svg", { viewBox: `0 0 ${Math.max(rows.length, 1)} 100`, preserveAspectRatio: "none", "aria-hidden": "true" }, series.map(s => h("path", { key: s.key, class: `tone-${s.tone || 1}`, d: linePath(s.key) }))),
                ...(rows[active.value] && !rows[active.value].missing ? series.filter(s => rows[active.value].values?.[s.key] != null).map(s => h("i", { key: "p" + s.key, class: ["achart-point", `tone-${s.tone || 1}`], style: { left: centre(active.value) + "%", bottom: pct(rows[active.value].values[s.key]) + "%" } })) : [])],
            hasData ? tooltip() : h("p", { class: "achart-empty" }, props.empty || "No data in this period."),
          ]),
          h("div", { class: "achart-x", "aria-hidden": "true" }, tickIndexes(rows.length, props.ticks).map(i => h("span", { key: i, class: { "is-start": i === 0 && last > 2, "is-end": i === last && last > 2 }, style: { left: (i === 0 && last > 2 ? 0 : i === last && last > 2 ? 100 : centre(i)) + "%" } }, rows[i].tick ?? rows[i].label))),
        ]),
        h("table", { class: "sr-only" }, [h("caption", props.title), h("tbody", rows.map((row, i) => h("tr", { key: i }, [h("th", { scope: "row" }, row.label), h("td", describe(row))])))]),
      ]);
    };
  },
};
