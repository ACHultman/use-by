// The dashboard. Every string that reaches the page goes in through
// textContent or a property, never parsed as markup: labels are whatever
// somebody typed, and summaries quote registries and certificates.
"use strict";

const $ = (id) => document.getElementById(id);
const DAY = 86_400_000;
const HORIZON_DAYS = 365;
const MAX_LANES = 24;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

function when(days) {
  if (days === null) return "no date";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days > 1) return `in ${days} days`;
  if (days === -1) return "expired today";
  return `expired ${-days - 1 === 1 ? "1 day" : `${-days - 1} days`} ago`;
}

function ago(iso, now) {
  if (iso === null) return "never";
  const ms = now - Date.parse(iso);
  if (ms < 90_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} minutes ago`;
  if (ms < 2 * DAY) return `${Math.round(ms / 3_600_000)} hours ago`;
  return `${Math.round(ms / DAY)} days ago`;
}

function verified(item, now) {
  if (item.kind === "manual") return "Not machine-checked. The date is the one you gave.";
  if (item.check_error !== null) {
    const last = item.last_verified_at ? ` Last verified ${ago(item.last_verified_at, now)}.` : "";
    return `Could not check ${ago(item.last_checked_at, now)}: ${item.check_error}${last}`;
  }
  if (item.last_verified_at === null) return "Never checked.";
  return `Verified ${ago(item.last_verified_at, now)}${item.stale ? " (stale)" : ""}.`;
}

const tag = (state) => el("span", { class: `tag ${state}`, text: state });
const dateOf = (item) => (item.expires ? item.expires.slice(0, 10) : "none");

function setStatus(text, isError = false) {
  const status = $("status");
  status.textContent = text;
  status.className = isError ? "error" : "";
}

async function api(path, body) {
  const options = body === undefined
    ? {}
    : { method: "POST", headers: { "content-type": "application/json", "x-use-by": "1" }, body: JSON.stringify(body) };
  const response = await fetch(path, { ...options, credentials: "same-origin" });
  const data = await response.json().catch(() => ({ error: `The server answered ${response.status}.` }));
  if (!response.ok) throw new Error(data.error || `The server answered ${response.status}.`);
  return data;
}

function renderCounts(items) {
  const count = (state) => items.filter((i) => i.state === state).length;
  const unverified = items.filter((i) => i.kind !== "manual" && (i.check_error !== null || i.last_verified_at === null)).length;
  const cells = [
    ["Expired", count("expired")],
    ["Problems", count("problem")],
    ["Due", count("due")],
    ["OK", count("ok")],
    ["Unverified", unverified],
  ];
  $("counts").replaceChildren(...cells.map(([name, n]) => el("li", {}, el("strong", { text: String(n) }), el("span", { text: name }))));
}

function renderAttention(items, now) {
  const due = items.filter((i) => ["expired", "problem", "due"].includes(i.state));
  if (due.length === 0) {
    const text = items.length === 0 ? "Nothing is tracked yet. Add something below." : "Nothing is expired, broken or inside its warning window.";
    $("attention").replaceChildren(el("p", { class: "empty", text }));
    return;
  }
  $("attention").replaceChildren(
    ...due.map((item) =>
      el(
        "article",
        { class: `card ${item.state}` },
        el("h3", {}, tag(item.state), el("span", { text: item.label }), el("span", { class: "when", text: item.expires ? `${dateOf(item)}, ${when(item.days_left)}` : "no date" })),
        ...item.problems.map((p) => el("p", { class: "problem-line", text: p })),
        ...(item.summary ? [el("p", { text: item.summary })] : []),
        el("p", {}, el("strong", { text: "If it lapses: " }), item.if_lapsed),
        el("p", { class: "meta", text: verified(item, now) }),
      ),
    ),
  );
}

function renderTimeline(items, now) {
  const dated = items.filter((i) => i.days_left !== null && i.days_left <= HORIZON_DAYS);
  const later = items.filter((i) => i.days_left !== null && i.days_left > HORIZON_DAYS).length;
  const undated = items.filter((i) => i.days_left === null).length;
  const timeline = $("timeline");
  if (dated.length === 0) {
    timeline.replaceChildren(el("p", { class: "empty", text: "Nothing with a date in the next 12 months." }));
  } else {
    const axis = el("div", { class: "axis", "aria-hidden": "true" });
    const start = new Date(now);
    for (let m = 0; m < 12; m++) {
      const tick = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, m === 0 ? start.getUTCDate() : 1));
      const position = m === 0 ? 0 : ((tick.getTime() - now) / DAY / HORIZON_DAYS) * 100;
      if (position < 0 || position > 97) continue;
      const label = el("span", { text: m === 0 ? "today" : tick.toLocaleString("en", { month: "short", timeZone: "UTC" }) });
      label.style.left = `${position}%`;
      if (m === 1 && position < 6) continue;
      axis.append(label);
    }
    const lanes = dated.slice(0, MAX_LANES).map((item) => {
      const width = Math.max(0, Math.min(100, (item.days_left / HORIZON_DAYS) * 100));
      const bar = el("div", { class: `bar ${item.state}` });
      bar.style.width = `${width}%`;
      const name = el("span", { class: "name", text: `${item.label}: ${dateOf(item)}, ${when(item.days_left)}` });
      return el("li", { class: "lane" }, name, bar);
    });
    timeline.replaceChildren(axis, el("ul", { class: "lanes" }, ...lanes));
  }
  const notes = [];
  if (dated.length > MAX_LANES) notes.push(`${dated.length - MAX_LANES} more in this window are in the table.`);
  if (later > 0) notes.push(`${later} more ${later === 1 ? "expires" : "expire"} later than that.`);
  if (undated > 0) notes.push(`${undated} ${undated === 1 ? "has" : "have"} no date.`);
  $("timeline-note").textContent = notes.join(" ");
}

function renderRows(items, now) {
  if (items.length === 0) {
    $("rows").replaceChildren(el("tr", {}, el("td", { colspan: "6", text: "Nothing is tracked yet." })));
    return;
  }
  $("rows").replaceChildren(
    ...items.map((item) => {
      const acts = el("td", { class: "acts" });
      if (item.kind === "manual") {
        const renew = el("button", { type: "button", class: "small" }, "Renewed", el("span", { class: "visually-hidden", text: `: set a new date for ${item.label}` }));
        renew.addEventListener("click", () => renewItem(item));
        acts.append(renew);
      }
      const remove = el("button", { type: "button", class: "small" }, "Remove", el("span", { class: "visually-hidden", text: ` ${item.label}` }));
      remove.addEventListener("click", () => removeItem(item));
      acts.append(remove);
      return el(
        "tr",
        {},
        el("td", {}, tag(item.state)),
        el("td", { class: "what" }, el("strong", { text: item.label }), el("code", { text: item.id }), ...item.problems.map((p) => el("div", { class: "meta", text: p }))),
        el("td", { class: "date" }, dateOf(item), el("div", { class: "meta", text: when(item.days_left) })),
        el("td", {}, el("span", { class: "meta", text: verified(item, now) })),
        el("td", { text: item.if_lapsed }),
        acts,
      );
    }),
  );
}

function render(data) {
  const now = Date.parse(data.as_of);
  $("as-of").textContent = `As of ${data.as_of.slice(0, 16).replace("T", " ")} UTC.`;
  renderCounts(data.items);
  renderAttention(data.items, now);
  renderTimeline(data.items, now);
  renderRows(data.items, now);
}

async function run(message, work, done) {
  setStatus(message);
  try {
    const data = await work();
    render(data);
    setStatus(typeof done === "function" ? done(data) : done);
  } catch (error) {
    setStatus(error.message, true);
  }
}

function renewItem(item) {
  const answer = window.prompt(`New expiry date for ${item.label} (YYYY-MM-DD)`, "");
  if (answer === null) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(answer.trim())) {
    setStatus("Write the date as YYYY-MM-DD, for example 2032-04-02.", true);
    return;
  }
  void run("Saving.", () => api("/api/renew", { id: item.id, expires: answer.trim() }), `${item.label} now expires ${answer.trim()}.`);
}

function removeItem(item) {
  if (!window.confirm(`Stop tracking ${item.label}? There is no undo.`)) return;
  void run("Removing.", () => api("/api/remove", { id: item.id }), `Stopped tracking ${item.label}.`);
}

const HINTS = {
  manual: ["Name", "Passport"],
  domain: ["Domain", "example.com"],
  tls: ["Host, or host:port", "example.com"],
  eol: ["Product@release", "nodejs@22"],
  npm: ["Package, or package@version", "request"],
  actions: ["GitHub repository, or a path", "owner/name"],
};

function syncForm() {
  const kind = $("kind").value;
  const manual = kind === "manual";
  $("expires-field").hidden = !manual;
  $("expires").required = manual;
  $("expires").disabled = !manual;
  $("target-label").textContent = HINTS[kind][0];
  $("target").placeholder = HINTS[kind][1];
}

$("kind").addEventListener("change", syncForm);

$("add").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const body = { kind: form.get("kind"), target: String(form.get("target")).trim() };
  if (body.kind === "manual") body.expires = form.get("expires");
  if (form.get("lead_days")) body.lead_days = Number(form.get("lead_days"));
  if (String(form.get("if_lapsed") || "").trim()) body.if_lapsed = String(form.get("if_lapsed")).trim();
  const checking = body.kind === "manual" ? "Saving." : "Saving, then checking it. This can take a few seconds.";
  void run(checking, () => api("/api/add", body), (data) => {
    if (data.created) {
      event.target.reset();
      syncForm();
      return `Tracking ${data.id}.`;
    }
    return `${data.id} was already tracked. Nothing changed.`;
  });
});

$("check").addEventListener("click", async () => {
  $("check").disabled = true;
  await run("Checking everything. This contacts each host and registry, a few seconds each.", () => api("/api/check", {}), "Checked.");
  $("check").disabled = false;
});

syncForm();
void run("Loading.", () => api("/api/items"), "");
