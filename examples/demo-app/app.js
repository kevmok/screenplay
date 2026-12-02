// Harbor: a pretend deploy dashboard to film screenplay demos against.
// No server and no storage: a reload starts from the same three projects, so every take
// starts from the same state. `?build=5` makes a build take 5 seconds instead of 20.

const BUILD_SECONDS = Number(new URLSearchParams(location.search).get("build")) || 20;

const FRAMEWORKS = {
  next: { label: "Next.js", short: "N", cls: "fw-next" },
  astro: { label: "Astro", short: "A", cls: "fw-astro" },
  vite: { label: "Vite", short: "V", cls: "fw-vite" },
  remix: { label: "Remix", short: "R", cls: "fw-remix" },
};

const REGIONS = ["Frankfurt", "Washington, D.C.", "Singapore", "São Paulo", "Sydney"];

const STAGES = [
  { name: "Clone", share: 0.06 },
  { name: "Install", share: 0.3 },
  { name: "Build", share: 0.4 },
  { name: "Test", share: 0.14 },
  { name: "Deploy", share: 0.1 },
];

const LOGS = [
  [0.0, "Cloning github.com/{repo} (branch: {branch})"],
  [0.04, "Cloned in 1.1s, commit {commit}"],
  [0.07, "Restoring build cache from last deploy"],
  [0.1, 'Running "npm ci"'],
  [0.2, "added 812 packages in 4.9s"],
  [0.33, "Installed dependencies"],
  [0.37, 'Running "npm run build"'],
  [0.45, "Compiling 214 modules"],
  [0.56, "Generating static pages (38/38)"],
  [0.66, "Optimizing images: 41 files, saved 2.3 MB"],
  [0.74, "Build completed, {bundle} kB first load JS"],
  [0.78, "Running {tests} tests"],
  [0.86, "{tests} passed, 0 failed"],
  [0.9, "Uploading 96 files to 18 regions"],
  [0.97, "Assigned {url}"],
];

const previews = (rows) =>
  rows.map(([branch, message, author, commit, status]) => ({
    branch,
    message,
    author,
    commit,
    status,
  }));

const projects = [
  {
    slug: "docs",
    name: "docs",
    repo: "acme/docs",
    fw: "astro",
    region: "Frankfurt",
    branch: "main",
    commit: "a41c9e0",
    status: "ready",
    when: "2 hours ago",
    took: 14.2,
    bundle: 96,
    lighthouse: 100,
    tests: 58,
    previews: previews([
      ["search-v2", "Add search to the API reference", "Maya Ruiz", "5d0e7b1", "ready"],
      ["typos", "Fix typos in the CLI guide", "Jon Park", "c81a03f", "ready"],
    ]),
  },
  {
    slug: "dashboard",
    name: "dashboard",
    repo: "acme/dashboard",
    fw: "next",
    region: "Washington, D.C.",
    branch: "main",
    commit: "7be21d4",
    status: "ready",
    when: "5 hours ago",
    took: 26.8,
    bundle: 214,
    lighthouse: 94,
    tests: 391,
    previews: previews([
      ["dark-mode", "Add a dark theme to every page", "Ana Silva", "4e1a9c2", "ready"],
      ["chart-tooltips", "Fix chart tooltips on Safari", "Jon Park", "93fd0b8", "ready"],
      ["next-16", "Bump next to 16.2", "Renovate", "1b7c6ea", "failed"],
    ]),
  },
  {
    slug: "api-gateway",
    name: "api-gateway",
    repo: "acme/api-gateway",
    fw: "vite",
    region: "Singapore",
    branch: "main",
    commit: "0f93b17",
    status: "ready",
    when: "Yesterday",
    took: 9.6,
    bundle: 61,
    lighthouse: 99,
    tests: 127,
    previews: previews([["rate-limits", "Rate limit by API key", "Ana Silva", "e2a4d51", "ready"]]),
  },
];

const ACTIVITY = [
  {
    project: "docs",
    message: "Add search to the API reference",
    who: "Maya Ruiz",
    took: "14s",
    when: "2h ago",
  },
  {
    project: "dashboard",
    message: "Fix chart tooltips on Safari",
    who: "Jon Park",
    took: "27s",
    when: "5h ago",
  },
  {
    project: "dashboard",
    message: "Bump next to 16.2",
    who: "Renovate",
    took: "31s",
    when: "9h ago",
  },
  {
    project: "api-gateway",
    message: "Rate limit by API key",
    who: "Ana Silva",
    took: "10s",
    when: "Yesterday",
  },
];

const builds = new Map(); // slug -> { start, timer }

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const urlOf = (p) => `${p.slug}-acme.harbor.app`;
const fwChip = (fw) =>
  `<span class="fw ${FRAMEWORKS[fw].cls}" aria-hidden="true">${FRAMEWORKS[fw].short}</span>`;
const nextFrame = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));
const icon = {
  check: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2.5 6.2 2.2 2.2 4.8-4.8"/></svg>',
  plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>',
  more: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="12.5" cy="8" r="1" fill="currentColor"/></svg>',
  redeploy:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5"/></svg>',
  visit:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H3.5A.5.5 0 0 0 3 3.5v9a.5.5 0 0 0 .5.5h9a.5.5 0 0 0 .5-.5V10M9 3h4v4M13 3 7.5 8.5"/></svg>',
  live: '<svg class="live-check" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.8 2.7L16.2 9.5"/></svg>',
  branch:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="4" r="1.6"/><circle cx="5" cy="12" r="1.6"/><circle cx="11" cy="6" r="1.6"/><path d="M5 5.6v4.8M11 7.6c0 2-2 2.4-6 2.8"/></svg>',
  promote:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V4M4.5 7.5 8 4l3.5 3.5"/></svg>',
  settings:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M3 11.5h10"/><circle cx="6" cy="4.5" r="1.6" fill="white"/><circle cx="10" cy="11.5" r="1.6" fill="white"/></svg>',
  env: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M5 7h6M5 10h3"/></svg>',
  globe:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.7 2.2 3.6 2.2 5.5S9.6 11.8 8 13.5C6.4 11.8 5.8 9.9 5.8 8S6.4 4.2 8 2.5z"/></svg>',
  trash:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>',
};

function setCrumbs(items) {
  $("#crumbs").innerHTML = items
    .map((it, i) =>
      i === items.length - 1
        ? `<li><span aria-current="page">${esc(it.label)}</span></li>`
        : `<li><a href="${it.href}">${esc(it.label)}</a></li>`,
    )
    .join("");
}

function setNav(name) {
  for (const a of document.querySelectorAll(".nav-link")) {
    if (a.dataset.nav === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

// ---------- Projects list ----------

function renderProjects() {
  setNav("projects");
  setCrumbs([{ label: "Acme Inc", href: "#/" }, { label: "Projects" }]);
  const live = projects.filter((p) => p.status === "ready").length;
  $("#view").innerHTML = `
    <div class="page-head">
      <div>
        <h1>Projects</h1>
        <p>${projects.length} projects, ${live} live. 23 deploys this week.</p>
      </div>
      <div class="actions">
        <button class="btn btn-primary" type="button" id="new-project">${icon.plus}New project</button>
      </div>
    </div>
    <div class="grid">
      ${projects
        .map(
          (p) => `
        <a class="card" href="#/p/${p.slug}">
          <div class="card-top">
            ${fwChip(p.fw)}
            <div>
              <div class="card-name">${esc(p.name)}</div>
              <div class="card-repo">${esc(p.repo)}</div>
            </div>
          </div>
          <div class="card-meta">
            ${p.status === "ready" ? '<span class="badge badge-ready">Ready</span>' : '<span class="badge badge-building">Building</span>'}
            <span>${esc(p.when)}</span>
            <span class="branch">${esc(p.branch)}</span>
          </div>
        </a>`,
        )
        .join("")}
    </div>
    <section class="activity" aria-labelledby="activity-title">
      <h2 id="activity-title">Recent deploys</h2>
      <table class="panel">
        <tbody>
          ${ACTIVITY.map(
            (a) => `
            <tr>
              <td class="a-project">${esc(a.project)}</td>
              <td class="a-msg">${esc(a.message)}</td>
              <td class="a-who">${esc(a.who)}</td>
              <td class="a-num">${a.took}</td>
              <td class="a-when">${a.when}</td>
            </tr>`,
          ).join("")}
        </tbody>
      </table>
    </section>`;
  $("#new-project").addEventListener("click", openNewProject);
}

// ---------- Dialogs ----------
// One recipe for every dialog: the dialog and its scrim fade in together over 200ms and leave
// faster, over 150ms. Both are CSS transitions, so closing while still opening reverses smoothly.

function openDialog(html, { label, onOpen }) {
  const trigger = document.activeElement;
  const scrim = $("#scrim");
  const dialog = document.createElement("div");
  dialog.className = "dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", label);
  dialog.innerHTML = html;
  scrim.hidden = false;
  document.body.append(dialog);
  nextFrame(() => {
    scrim.dataset.open = "";
    dialog.dataset.open = "";
  });

  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  function close({ restoreFocus = true } = {}) {
    document.removeEventListener("keydown", onKey);
    delete scrim.dataset.open;
    delete dialog.dataset.open;
    dialog.inert = true;
    afterTransition(dialog, () => {
      dialog.remove();
      if (!document.querySelector(".dialog")) scrim.hidden = true;
    });
    if (restoreFocus) trigger?.focus?.();
  }
  document.addEventListener("keydown", onKey);
  scrim.onclick = () => close();
  for (const b of dialog.querySelectorAll("[data-close]"))
    b.addEventListener("click", () => close());
  onOpen?.(dialog, close);
}

/** Run `fn` once `el` finishes its transition, or right away when there is none to wait for. */
function afterTransition(el, fn) {
  const ms = Math.max(
    ...getComputedStyle(el)
      .transitionDuration.split(",")
      .map((d) => parseFloat(d) * (d.includes("ms") ? 1 : 1000)),
  );
  if (!ms) {
    fn();
    return;
  }
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      fn();
    }
  };
  el.addEventListener("transitionend", finish, { once: true });
  setTimeout(finish, ms + 50);
}

function openNewProject() {
  openDialog(
    `
    <header>
      <h2 id="np-title">New project</h2>
      <p>Import a repository. Harbor builds it and deploys every push to main.</p>
    </header>
    <form novalidate>
      <div class="field">
        <label for="np-name">Project name</label>
        <input id="np-name" type="text" autocomplete="off" spellcheck="false">
        <span class="hint" id="np-hint">Deploys to <code>your-project-acme.harbor.app</code></span>
      </div>
      <fieldset class="field">
        <legend>Framework</legend>
        <div class="segmented">
          ${Object.entries(FRAMEWORKS)
            .map(
              ([key, f], i) => `
            <label>${fwChip(key)}${f.label}<input type="radio" name="fw" value="${key}" ${i === 0 ? "checked" : ""}></label>`,
            )
            .join("")}
        </div>
      </fieldset>
      <div class="field">
        <label for="np-repo">Repository</label>
        <select id="np-repo">
          <option>acme/storefront</option>
          <option>acme/blog</option>
          <option>acme/status-page</option>
        </select>
      </div>
      <footer>
        <button class="btn btn-ghost" type="button" data-close>Cancel</button>
        <button class="btn btn-primary" type="submit">Create project</button>
      </footer>
    </form>`,
    {
      label: "np-title",
      onOpen(dialog, close) {
        const name = $("#np-name", dialog);
        name.addEventListener("input", () => {
          const slug = slugify(name.value) || "your-project";
          $("#np-hint", dialog).innerHTML = `Deploys to <code>${esc(slug)}-acme.harbor.app</code>`;
        });
        name.focus();
        $("form", dialog).addEventListener("submit", (e) => {
          e.preventDefault();
          const slug = slugify(name.value);
          if (!slug) {
            name.focus();
            return;
          }
          const project = {
            slug,
            name: slug,
            repo: $("#np-repo", dialog).value,
            fw: $("input[name=fw]:checked", dialog).value,
            region: "Frankfurt",
            branch: "main",
            commit: "c3d58f2",
            status: "building",
            when: "Just now",
            first: true,
            bundle: 182,
            lighthouse: 98,
            tests: 214,
            took: 0,
            previews: [],
          };
          projects.unshift(project);
          close({ restoreFocus: false });
          location.hash = `#/p/${slug}`;
          startBuild(project);
        });
      },
    },
  );
}

function slugify(s) {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function confirmPromote(p, pv) {
  openDialog(
    `
    <header>
      <h2 id="pr-title">Promote ${esc(pv.branch)} to production?</h2>
      <p><code>${esc(urlOf(p))}</code> will serve "${esc(pv.message)}" (${esc(pv.commit)}). The current deployment stays one click away if you need to roll back.</p>
    </header>
    <footer class="dialog-actions">
      <button class="btn btn-ghost" type="button" data-close>Cancel</button>
      <button class="btn btn-primary" type="button" id="pr-confirm">${icon.promote}Promote to production</button>
    </footer>`,
    {
      label: "pr-title",
      onOpen(dialog, close) {
        $("#pr-confirm", dialog).focus();
        $("#pr-confirm", dialog).addEventListener("click", () => {
          close({ restoreFocus: false });
          p.branch = pv.branch;
          p.commit = pv.commit;
          p.first = false;
          p.promoted = pv.branch;
          startBuild(p);
        });
      },
    },
  );
}

// ---------- Project page ----------

function renderProject(slug) {
  const p = projects.find((x) => x.slug === slug);
  if (!p) {
    location.hash = "#/";
    return;
  }
  setNav("projects");
  setCrumbs([
    { label: "Acme Inc", href: "#/" },
    { label: "Projects", href: "#/" },
    { label: p.name },
  ]);
  $("#view").innerHTML = `
    <div class="page-head">
      <div class="project-title">
        ${p.logo ? `<img class="fw logo" src="${p.logo}" alt="">` : fwChip(p.fw)}
        <div>
          <h1>${esc(p.name)}</h1>
          <p>${esc(p.repo)} · ${esc(FRAMEWORKS[p.fw].label)} · ${esc(p.region)}</p>
        </div>
      </div>
      <div class="actions">
        <button class="btn" type="button" id="visit">${icon.visit}Visit</button>
        <button class="btn" type="button" id="redeploy">${icon.redeploy}Redeploy</button>
        <div class="menu-wrap">
          <button class="btn btn-icon" type="button" id="more" aria-label="Project settings" aria-haspopup="menu" aria-expanded="false">${icon.more}</button>
        </div>
      </div>
    </div>
    <section class="panel deploy" aria-labelledby="deploy-title">
      <div class="deploy-main" role="group" aria-label="Production status">
        <div class="deploy-head">
          <h2 id="deploy-title">Production</h2>
          <span class="source" id="source"></span>
          <span class="elapsed" id="elapsed"></span>
        </div>
        <div class="live" id="live" role="group" aria-label="Live deployment">
          <span class="swap"><span class="spinner" aria-hidden="true"></span>${icon.live}</span>
          <div class="live-text">
            <strong id="live-title"></strong>
            <a href="#/p/${p.slug}">${urlOf(p)}</a>
          </div>
        </div>
        <div>
          <div class="progress" id="progress" role="progressbar" aria-label="Build progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="progress-fill" id="progress-fill"></div>
          </div>
          <div class="progress-row">
            <span id="build-status" role="status"></span>
            <span id="percent"></span>
          </div>
        </div>
        <ol class="steps" id="steps">
          ${STAGES.map(
            (s) => `
            <li class="step">
              <span class="dot"><span class="spinner" aria-hidden="true"></span>${icon.check}</span>
              <span class="step-text"><span class="step-name">${s.name}</span><span class="took"></span></span>
            </li>`,
          ).join("")}
        </ol>
      </div>
      <div class="log" id="log" aria-label="Build log"></div>
    </section>
    <div class="lower">
      <section class="panel results" id="metrics" role="group" aria-labelledby="results-title">
        <h2 id="results-title">Build results</h2>
        <div class="metrics">
          ${metricTile("Build time", "time")}
          ${metricTile("First load JS", "bundle")}
          ${metricTile("Lighthouse", "lighthouse")}
          ${metricTile("Tests", "tests")}
        </div>
      </section>
      <section class="panel previews" aria-labelledby="previews-title">
        <h2 id="previews-title">Preview deployments</h2>
        <ul id="preview-list"></ul>
      </section>
    </div>`;

  $("#more").addEventListener("click", toggleMenu);
  $("#redeploy").addEventListener("click", () => {
    p.first = false;
    startBuild(p);
  });
  $("#visit").addEventListener("click", () => toast(`Opening ${urlOf(p)}`));

  if (p.status === "building" && builds.has(p.slug)) paintBuild(p);
  else paintDone(p, false);
}

function metricTile(label, key) {
  return `
    <div class="metric" data-metric="${key}">
      <div class="metric-label">${label}</div>
      <div class="metric-value"></div>
      <div class="metric-note"></div>
    </div>`;
}

function paintPreviews(p) {
  const list = $("#preview-list");
  if (!list) return;
  const building = p.status === "building";
  list.innerHTML =
    p.previews
      .map((pv) => {
        const current = p.promoted === pv.branch;
        const action =
          pv.status === "failed"
            ? '<span class="badge badge-failed">Failed</span>'
            : current
              ? `<span class="badge ${building ? "badge-building" : "badge-ready"}">${building ? "Promoting" : "In production"}</span>`
              : `<button class="btn btn-small" type="button" data-branch="${esc(pv.branch)}" aria-label="Promote ${esc(pv.branch)}" ${building ? "disabled" : ""}>${icon.promote}Promote</button>`;
        return `
      <li class="preview">
        <span class="preview-branch">${icon.branch}${esc(pv.branch)}</span>
        <span class="preview-msg">${esc(pv.message)}</span>
        <span class="preview-action">${action}</span>
      </li>`;
      })
      .join("") ||
    '<li class="preview preview-empty">Push a branch to get its own preview URL.</li>';
  for (const b of list.querySelectorAll("button[data-branch]")) {
    b.addEventListener("click", () =>
      confirmPromote(
        p,
        p.previews.find((pv) => pv.branch === b.dataset.branch),
      ),
    );
  }
}

function startBuild(p) {
  const old = builds.get(p.slug);
  if (old) clearInterval(old.timer);
  p.status = "building";
  const b = { start: performance.now() };
  b.timer = setInterval(() => paintBuild(p), 100);
  builds.set(p.slug, b);
  if (location.hash === `#/p/${p.slug}` && $("#progress")) {
    // Stay on the page and turn it over to the new build, so nothing jumps.
    $("#log").replaceChildren();
    $("#progress").classList.remove("done");
    paintBuild(p);
  }
}

function paintBuild(p) {
  const b = builds.get(p.slug);
  if (!b || location.hash !== `#/p/${p.slug}` || !$("#progress")) return;
  const elapsed = (performance.now() - b.start) / 1000;
  const f = Math.min(1, elapsed / BUILD_SECONDS);

  if ($("#live").dataset.state !== "building") {
    $("#live").dataset.state = "building";
    $("#metrics").dataset.state = "building";
    $("#visit").disabled = true;
    $("#redeploy").disabled = true;
    paintPreviews(p);
  }
  setText("#live-title", `Deploying ${p.branch} to production`);
  setText("#source", `${p.branch} · ${p.commit}`);
  $("#progress-fill").style.transform = `scaleX(${f})`;
  $("#progress").setAttribute("aria-valuenow", String(Math.round(f * 100)));
  setText("#percent", `${Math.round(f * 100)}%`);
  setText("#elapsed", clock(elapsed));

  let acc = 0;
  let current = STAGES[STAGES.length - 1].name;
  const items = document.querySelectorAll("#steps .step");
  STAGES.forEach((s, i) => {
    const from = acc;
    acc += s.share;
    const li = items[i];
    const state = f >= acc ? "done" : f >= from ? "active" : "waiting";
    if (li.dataset.state !== state) li.dataset.state = state;
    if (state === "active") current = s.name;
    li.querySelector(".took").textContent =
      state === "done" ? `${(s.share * BUILD_SECONDS).toFixed(1)}s` : "";
  });
  setText("#build-status", `${current}…`);

  const log = $("#log");
  const due = LOGS.filter(([at]) => at <= f).length;
  for (let i = log.childElementCount; i < due; i++) appendLog(p, LOGS[i], BUILD_SECONDS, true);

  if (f >= 1) {
    clearInterval(b.timer);
    builds.delete(p.slug);
    p.status = "ready";
    p.took = Math.round(elapsed * 10) / 10;
    p.when = "Just now";
    paintDone(p, true);
  }
}

function appendLog(p, [at, text], total, animate) {
  const line = document.createElement("div");
  line.className = "log-line";
  if (at === LOGS[LOGS.length - 1][0]) line.classList.add("ok");
  if (animate) line.classList.add("enter");
  const fill = text
    .replace("{repo}", p.repo)
    .replace("{branch}", p.branch)
    .replace("{commit}", p.commit)
    .replace("{url}", urlOf(p))
    .replace("{bundle}", p.bundle)
    .replaceAll("{tests}", p.tests);
  line.innerHTML = `<span class="t">${clock(at * total)}</span>${esc(fill)}`;
  $("#log").append(line);
}

/**
 * The finished state. `fresh` is true when a build just finished in front of the viewer, so
 * the results animate in. A project that is already live opens with them at rest.
 */
function paintDone(p, fresh) {
  $("#progress").classList.add("done");
  $("#progress-fill").style.transform = "scaleX(1)";
  $("#progress").setAttribute("aria-valuenow", "100");
  setText("#percent", "100%");
  setText("#elapsed", clock(p.took));
  setText("#source", `${p.branch} · ${p.commit}`);
  document.querySelectorAll("#steps .step").forEach((li, i) => {
    li.dataset.state = "done";
    li.querySelector(".took").textContent = `${(STAGES[i].share * p.took).toFixed(1)}s`;
  });
  setText("#build-status", `Ready. Deployed in ${p.took.toFixed(1)}s`);
  if (!fresh) for (const l of LOGS) appendLog(p, l, p.took, false);

  $("#visit").disabled = false;
  $("#redeploy").disabled = false;
  setText("#live-title", `Live in ${p.region}`);
  $("#live").dataset.state = "ready";

  const m = $("#metrics");
  const set = (key, value, note, good) => {
    const tile = m.querySelector(`[data-metric="${key}"]`);
    tile.querySelector(".metric-value").innerHTML = value;
    const n = tile.querySelector(".metric-note");
    n.textContent = note;
    n.classList.toggle("good", !!good);
  };
  set("time", `${p.took.toFixed(1)}<small>s</small>`, "5 stages");
  set(
    "bundle",
    `${p.bundle}<small>kB</small>`,
    p.first ? "First deploy" : "4% smaller than last deploy",
    !p.first,
  );
  set(
    "lighthouse",
    `<span class="score">${p.lighthouse}</span><small>Performance</small>`,
    "Mobile, simulated 4G",
  );
  set("tests", `${p.tests}<small>passed</small>`, "0 failed", true);
  m.dataset.state = fresh ? "fresh" : "ready";
  paintPreviews(p);
}

function setText(sel, text) {
  const el = $(sel);
  if (el && el.textContent !== text) el.textContent = text;
}

function clock(sec) {
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---------- Settings menu ----------
// Scales from the trigger's corner with a 4px nudge down as it opens, and closes faster.

function toggleMenu() {
  const btn = $("#more");
  if ($(".menu[data-open]")) {
    closeMenu();
    return;
  }
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Project settings");
  menu.innerHTML = `
    <button role="menuitem" type="button" data-open="general">${icon.settings}General</button>
    <button role="menuitem" type="button" data-open="env">${icon.env}Environment variables</button>
    <button role="menuitem" type="button">${icon.globe}Domains</button>
    <hr>
    <button role="menuitem" type="button" class="danger">${icon.trash}Delete project</button>`;
  btn.after(menu);
  nextFrame(() => {
    menu.dataset.open = "";
  });
  btn.setAttribute("aria-expanded", "true");
  for (const item of menu.querySelectorAll("[role=menuitem]")) {
    item.addEventListener("click", () => {
      closeMenu();
      const p = projects.find((x) => location.hash === `#/p/${x.slug}`);
      if (item.dataset.open === "general" && p) openGeneral(p);
      else if (item.dataset.open === "env" && p) openEnv(p);
      else toast(`${item.textContent.trim()} is not part of this demo`);
    });
  }
  setTimeout(() => document.addEventListener("click", outside), 0);
  document.addEventListener("keydown", escClose);
}

function outside(e) {
  if (!e.target.closest(".menu")) closeMenu();
}
function escClose(e) {
  if (e.key === "Escape") closeMenu();
}
function closeMenu() {
  for (const menu of document.querySelectorAll(".menu")) {
    if (menu.inert) continue;
    delete menu.dataset.open;
    menu.inert = true;
    afterTransition(menu, () => menu.remove());
  }
  $("#more")?.setAttribute("aria-expanded", "false");
  document.removeEventListener("click", outside);
  document.removeEventListener("keydown", escClose);
}

// ---------- General settings ----------
// The region is a listbox that opens under its button, as most design systems draw a select, and
// the logo is a file input its label draws as a button: the two kinds of control a recording sees.

function openGeneral(p) {
  let region = p.region;
  let logo = p.logo;
  openDialog(
    `
    <header>
      <h2 id="gs-title">General settings</h2>
      <p>Where ${esc(p.name)} runs, and the logo the dashboard shows for it.</p>
    </header>
    <form novalidate>
      <div class="field">
        <span class="label" id="gs-region-label">Region</span>
        <div class="combo">
          <button type="button" class="combo-button" id="gs-region" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="gs-region-label" aria-controls="gs-regions">
            <span id="gs-region-value">${esc(region)}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>
          </button>
          <ul class="listbox" id="gs-regions" role="listbox" aria-labelledby="gs-region-label" tabindex="-1">
            ${REGIONS.map((r) => `<li role="option" aria-selected="${r === region}">${icon.check}${esc(r)}</li>`).join("")}
          </ul>
        </div>
        <span class="hint">New deployments build and serve from here.</span>
      </div>
      <div class="field">
        <span class="label">Logo</span>
        <div class="logo-row">
          <span class="logo-preview" id="gs-logo-preview">${logo ? `<img src="${logo}" alt="">` : fwChip(p.fw)}</span>
          <label class="btn btn-small" for="gs-logo">Upload logo</label>
          <input id="gs-logo" type="file" accept="image/*" hidden>
          <span class="hint" id="gs-logo-name">PNG or SVG, square</span>
        </div>
      </div>
      <footer>
        <button class="btn btn-ghost" type="button" data-close>Cancel</button>
        <button class="btn btn-primary" type="submit">Save</button>
      </footer>
    </form>`,
    {
      label: "gs-title",
      onOpen(dialog, close) {
        const button = $("#gs-region", dialog);
        const list = $("#gs-regions", dialog);
        const setOpen = (open) => {
          button.setAttribute("aria-expanded", String(open));
          if (open) list.dataset.open = "";
          else delete list.dataset.open;
        };
        button.addEventListener("click", () =>
          setOpen(button.getAttribute("aria-expanded") !== "true"),
        );
        for (const option of list.querySelectorAll("[role=option]")) {
          option.addEventListener("click", () => {
            region = option.textContent.trim();
            for (const o of list.querySelectorAll("[role=option]"))
              o.setAttribute("aria-selected", String(o === option));
            $("#gs-region-value", dialog).textContent = region;
            setOpen(false);
            button.focus();
          });
        }
        $("#gs-logo", dialog).addEventListener("change", (e) => {
          const file = e.target.files[0];
          if (!file) return;
          logo = URL.createObjectURL(file);
          $("#gs-logo-preview", dialog).innerHTML = `<img src="${logo}" alt="">`;
          $("#gs-logo-name", dialog).textContent = file.name;
        });
        $("form", dialog).addEventListener("submit", (e) => {
          e.preventDefault();
          p.region = region;
          p.logo = logo;
          close({ restoreFocus: false });
          renderProject(p.slug);
          toast("Saved general settings");
        });
      },
    },
  );
}

// ---------- Environment variables ----------
// Every value is shown in full, as a dashboard shows one after "Reveal": the API key and the
// email are what a recording has to hide. The key is made up, in no real service's format.

const ENV = [
  { name: "DATABASE_URL", value: "postgres://app@db.internal:5432/{slug}", scope: "All" },
  {
    name: "HARBOR_API_KEY",
    value: "hbk_live_7Qm2xV9pLs4Tn8Rw3Yc6Zd1F",
    scope: "Production",
    secret: true,
  },
  { name: "SUPPORT_EMAIL", value: "ana.silva@acme.dev", scope: "All" },
  { name: "PUBLIC_API_URL", value: "https://api.acme.dev/v2", scope: "All" },
  { name: "LOG_LEVEL", value: "info", scope: "Preview" },
];

function openEnv(p) {
  openDialog(
    `
    <header>
      <h2 id="env-title">Environment variables</h2>
      <p>Read by every build of ${esc(p.name)}. Values are encrypted at rest.</p>
    </header>
    <ul class="env-list">
      ${ENV.map(
        (v) => `
        <li class="env" data-var="${v.name}">
          <span class="env-name">${v.name}</span>
          <span class="env-value"${v.secret ? " data-secret" : ""}>${esc(v.value.replace("{slug}", p.slug))}</span>
          <span class="env-scope">${v.scope}</span>
        </li>`,
      ).join("")}
    </ul>
    <div class="dialog-actions">
      <button class="btn" type="button" id="env-add">${icon.plus}Add variable</button>
      <button class="btn btn-primary" type="button" data-close>Done</button>
    </div>`,
    {
      label: "env-title",
      onOpen(dialog) {
        dialog.classList.add("dialog-wide");
        $("#env-add", dialog).addEventListener("click", () =>
          toast("Adding a variable is not part of this demo"),
        );
      },
    },
  );
}

// ---------- Toast ----------

let toastTimer;
function toast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.dataset.open = "";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => delete el.dataset.open, 2200);
}

// ---------- Router ----------

function route() {
  closeMenu();
  const hash = location.hash || "#/";
  const m = hash.match(/^#\/p\/([\w-]+)/);
  if (m) renderProject(m[1]);
  else if (hash === "#/") renderProjects();
  else {
    const name = hash.slice(2);
    setNav(name);
    setCrumbs([
      { label: "Acme Inc", href: "#/" },
      { label: name[0].toUpperCase() + name.slice(1) },
    ]);
    $("#view").innerHTML =
      `<div class="empty">Nothing here yet. This demo only has <a href="#/">Projects</a>.</div>`;
  }
}

window.addEventListener("hashchange", route);
route();
