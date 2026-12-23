const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const main = $("#main");
let courses = [], state = null;

async function api(path, method = "GET", body) {
  const r = await fetch(`/api/courses${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({ error: "Unexpected response." }));
  if (!r.ok) throw Object.assign(new Error(data.error || "Request failed."), { data });
  return data;
}
const readText = (file) => file ? file.text() : Promise.resolve(undefined);
const readBase64 = (file) => new Promise((ok, no) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result).split(",")[1]);
  fr.onerror = no;
  fr.readAsDataURL(file);
});
const msg = (el, text, cls = "err") => { el.className = `msg ${cls}`; el.innerHTML = text; };
const cid = () => state?.id;

async function load(selectId) {
  ({ courses } = await api(""));
  const sel = $("#course");
  sel.innerHTML = courses.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join("") + `<option value="new">New course…</option>`;
  const id = selectId ?? localStorage.getItem("course") ?? courses[0]?.id;
  if (!courses.length || id === "new" || !courses.some((c) => c.id === id)) { sel.value = "new"; return renderNew(); }
  sel.value = id;
  localStorage.setItem("course", id);
  state = await api(`/${id}`);
  render();
}
$("#course").onchange = (e) => (e.target.value === "new" ? renderNew() : load(e.target.value));

function teacherFields(t = {}) {
  return `<label>Instructor first name<input type="text" name="firstName" value="${esc(t.firstName)}" required></label>
    <label>Last name<input type="text" name="lastName" value="${esc(t.lastName)}" required></label>
    <label>Email<input type="email" name="email" value="${esc(t.email)}" required></label>`;
}

function renderNew() {
  state = null;
  main.innerHTML = `<section class="card"><h2>New course</h2><form id="new">
    <div class="row"><label style="flex:1">Title<input type="text" name="title" required></label></div>
    <div class="row">${teacherFields()}</div>
    <div class="row"><button class="primary">Create</button></div><p class="msg" id="new-msg"></p></form></section>`;
  $("#new").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const { id } = await api("", "POST", { title: f.get("title"), teacher: { firstName: f.get("firstName"), lastName: f.get("lastName"), email: f.get("email") } });
      load(id);
    } catch (err) { msg($("#new-msg"), esc(err.message)); }
  };
}

function render() {
  const s = state, syl = s.syllabus;
  main.innerHTML = `
  <section class="card"><h2>Course</h2><form id="course-form">
    <div class="row"><label style="flex:1">Title<input type="text" name="title" value="${esc(s.title)}"></label></div>
    <div class="row">${teacherFields(s.teacher)}<button>Save</button></div><p class="msg" id="course-msg"></p></form></section>

  <section class="card"><h2>Roster <span class="tag">${s.students ? `${s.students} students` : "none yet"}</span></h2>
    <div class="row"><input type="file" id="roster-file" accept=".csv,text/csv"><button id="roster-up">Upload</button></div>
    <p class="msg" id="roster-msg"></p></section>

  <section class="card"><h2>Syllabus <span class="tag">${!syl ? "none yet" : syl.confirmed ? "confirmed" : "draft"}</span></h2>
    <div class="row"><input type="file" id="syl-file" accept=".pdf,.doc,.docx,.txt,.md"><button id="syl-up" ${s.students ? "" : "disabled"}>Read</button></div>
    <p class="msg" id="syl-msg"></p>
    <div id="syl-form"></div></section>

  <section class="card" id="items-card" hidden><h2>Gradebook items</h2><div id="items"></div></section>

  <section class="card"><h2>Weekly export</h2>
    <div class="row">
      <label>Grades<input type="file" id="grades-file" accept=".csv,text/csv"></label>
      <label>Content activity<input type="file" id="content-file" accept=".csv,text/csv"></label>
      <label>Exported<input type="datetime-local" id="exported" value="${localNow()}"></label>
      <button class="primary" id="run" ${s.students ? "" : "disabled"}>Process</button>
    </div>
    <div id="run-out">${s.lastRun ? stepsHtml(s.lastRun.steps, s.lastRun.at) : ""}</div>
    ${s.uploads.length ? `<p class="muted" style="margin:10px 0 0">Uploads: ${s.uploads.map(esc).join(" · ")}</p>` : ""}
  </section>`;

  $("#course-form").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      state = await api(`/${cid()}`, "PUT", { title: f.get("title"), teacher: { firstName: f.get("firstName"), lastName: f.get("lastName"), email: f.get("email") } });
      await load(cid());
    } catch (err) { msg($("#course-msg"), esc(err.message)); }
  };
  $("#roster-up").onclick = async () => {
    const file = $("#roster-file").files[0];
    if (!file) return msg($("#roster-msg"), "Choose a CSV file.");
    try {
      const r = await api(`/${cid()}/roster`, "POST", { csv: await file.text() });
      await load(cid());
      msg($("#roster-msg"), `${r.count} students${r.added ? `, ${r.added} new` : ""}.`, "ok");
    } catch (err) { msg($("#roster-msg"), esc(err.message)); }
  };
  $("#syl-up").onclick = async (e) => {
    const file = $("#syl-file").files[0];
    if (!file) return msg($("#syl-msg"), "Choose a file.");
    e.target.disabled = true;
    msg($("#syl-msg"), "Reading…", "muted");
    try {
      const r = await api(`/${cid()}/syllabus`, "POST", { fileName: file.name, fileBase64: await readBase64(file) });
      state.syllabus = r.syllabus;
      $("#syl-msg").textContent = "";
      renderSyllabus();
    } catch (err) { msg($("#syl-msg"), esc(err.message)); }
    e.target.disabled = false;
  };
  $("#run").onclick = runWeek;
  renderSyllabus();
  if (syl?.confirmed) renderItems();
}

const localNow = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function renderSyllabus() {
  const syl = state.syllabus, box = $("#syl-form");
  if (!syl) { box.innerHTML = ""; return; }
  const cats = syl.categories.length ? syl.categories : [{ name: "", weight: "", drop_lowest: 0, expected_items: null }];
  const scale = syl.letter_scale.length ? syl.letter_scale : [{ letter: "A", min: 90 }, { letter: "B", min: 80 }, { letter: "C", min: 70 }, { letter: "D", min: 60 }];
  const lp = syl.late_policy ?? {};
  box.innerHTML = `
    ${syl.problems?.length ? `<ul class="plain msg err">${syl.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    ${syl.uncertain?.length ? `<ul class="plain msg warn">${syl.uncertain.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    <table id="cats"><thead><tr><th>Category</th><th>Weight %</th><th>Drop lowest</th><th>Items</th><th></th></tr></thead><tbody>
    ${cats.map(catRow).join("")}</tbody></table>
    <div class="row"><button class="link" id="add-cat">Add category</button><span class="total" id="total"></span></div>
    <div class="row">
      <table id="scale" style="width:auto"><thead><tr><th>Letter</th><th>Minimum %</th></tr></thead><tbody>
      ${scale.map((l) => `<tr><td><input type="text" name="letter" value="${esc(l.letter)}" style="width:60px"></td><td><input type="number" name="min" value="${esc(l.min)}" step="0.01"></td></tr>`).join("")}
      </tbody></table>
      <div style="display:grid;gap:8px">
        <label>Required grade<select id="pass">${["", ...scale.map((l) => l.letter)].map((l) => `<option ${l === (syl.pass_letter ?? "") ? "selected" : ""} value="${esc(l)}">${l ? esc(l) : "Lowest passing letter"}</option>`).join("")}</select></label>
        <label>Late work<select id="late">${["yes", "no", "unclear"].map((v) => `<option ${v === lp.accepted ? "selected" : ""}>${v}</option>`).join("")}</select></label>
        <div class="row" style="margin:0"><label>Late penalty %<input type="number" id="penalty" value="${esc(lp.penalty_pct ?? "")}"></label>
        <label>Accepted for days<input type="number" id="window" value="${esc(lp.window_days ?? "")}"></label></div>
      </div>
    </div>
    <div class="row"><button class="primary" id="syl-save">${syl.confirmed ? "Save" : "Confirm"}</button></div>
    <p class="msg" id="syl-save-msg"></p>`;
  const total = () => {
    const t = [...box.querySelectorAll('#cats [name="weight"]')].reduce((a, i) => a + (Number(i.value) || 0), 0);
    const el = $("#total");
    el.textContent = `Total ${+t.toFixed(2)}%`;
    el.classList.toggle("bad", Math.abs(t - 100) > 0.5);
  };
  box.oninput = total;
  total();
  $("#add-cat").onclick = () => { $("#cats tbody").insertAdjacentHTML("beforeend", catRow({ name: "", weight: "", drop_lowest: 0, expected_items: null })); };
  box.onclick = (e) => { if (e.target.matches(".del")) { e.target.closest("tr").remove(); total(); } };
  $("#syl-save").onclick = async () => {
    const rows = (sel) => [...box.querySelectorAll(`${sel} tbody tr`)].map((tr) => Object.fromEntries([...tr.querySelectorAll("[name]")].map((i) => [i.name, i.value])));
    try {
      const r = await api(`/${cid()}/syllabus`, "PUT", {
        categories: rows("#cats"), letter_scale: rows("#scale"), pass_letter: $("#pass").value,
        late_policy: { accepted: $("#late").value, penalty_pct: $("#penalty").value, window_days: $("#window").value },
      });
      await load(cid());
      msg($("#syl-save-msg"), "Saved.", "ok");
    } catch (err) { msg($("#syl-save-msg"), esc(err.message)); }
  };
}
const catRow = (c) => `<tr><td><input type="text" name="name" value="${esc(c.name)}"></td><td><input type="number" name="weight" value="${esc(c.weight)}" step="0.01"></td>
  <td><input type="number" name="drop_lowest" value="${esc(c.drop_lowest ?? 0)}" min="0"></td><td><input type="number" name="expected_items" value="${esc(c.expected_items ?? "")}" min="0"></td>
  <td><button class="link del" type="button">Remove</button></td></tr>`;

async function renderItems() {
  const { map, pending } = await api(`/${cid()}/items`);
  const names = [...new Set([...Object.keys(map), ...pending])].sort();
  const card = $("#items-card");
  card.hidden = !names.length;
  if (!names.length) return;
  const cats = state.syllabus.categories.map((c) => c.name);
  $("#items").innerHTML = `<table><thead><tr><th>Item</th><th>Category</th></tr></thead><tbody>
    ${names.map((n) => `<tr class="${pending.includes(n) ? "pending" : ""}"><td>${esc(n)}</td><td><select data-item="${esc(n)}">
      ${pending.includes(n) ? `<option value="" selected>Not matched yet</option>` : ""}
      ${cats.map((c) => `<option ${map[n] === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
      <option value="__none" ${n in map && map[n] === null ? "selected" : ""}>Doesn't count</option></select></td></tr>`).join("")}
    </tbody></table><div class="row"><button id="items-save">Save</button></div><p class="msg" id="items-msg"></p>`;
  $("#items-save").onclick = async () => {
    const edits = {};
    for (const s of document.querySelectorAll("[data-item]")) if (s.value) edits[s.dataset.item] = s.value === "__none" ? null : s.value;
    try { await api(`/${cid()}/items`, "PUT", { map: edits }); msg($("#items-msg"), "Saved. Applies from the next processed week.", "ok"); renderItems(); }
    catch (err) { msg($("#items-msg"), esc(err.message)); }
  };
}

const STEP = { anonymize: "Anonymize", "match items to syllabus": "Match items", numbers: "Numbers", detect: "Detect", report: "Report", dashboard: "Dashboard" };
function stepsHtml(steps = [], at) {
  return `<ul class="plain steps">${steps.map((s) => {
    const lines = [...(s.errors ?? []), ...(s.failures ?? []), ...(s.warnings ?? [])];
    const extra = s.name === "anonymize" && s.summary ? ` <span class="muted">${s.summary.students_in_export} students, ${s.summary.values_redacted} values redacted, ${s.summary.columns_dropped.length} columns dropped</span>`
      : s.name === "numbers" && s.week_end ? ` <span class="muted">week ending ${s.week_end}${s.backfilled?.length ? `, ${s.backfilled.length} earlier weeks rebuilt` : ""}</span>`
      : s.name === "detect" && s.ok ? ` <span class="muted">${s.flagged} flagged</span>`
      : s.name === "match items to syllabus" && s.skipped ? ` <span class="muted">${esc(s.skipped)}</span>`
      : s.name === "match items to syllabus" && s.mapped ? ` <span class="muted">${s.mapped} new</span>` : "";
    return `<li>${s.ok ? "✓" : "✗"} ${STEP[s.name] ?? esc(s.name)}${extra}${lines.length ? `<ul class="plain">${lines.map((l) => `<li class="${s.ok ? "muted" : "msg err"}">${esc(l)}</li>`).join("")}</ul>` : ""}</li>`;
  }).join("")}</ul>${at ? `<p class="muted">${new Date(at).toLocaleString()}</p>` : ""}${steps.some((s) => s.name === "dashboard") ? `<a href="/dashboard">Open dashboard</a>` : ""}`;
}

async function runWeek(e) {
  const grades = $("#grades-file").files[0], content = $("#content-file").files[0];
  const out = $("#run-out");
  if (!grades) return (out.innerHTML = `<p class="msg err">Choose the grades export.</p>`);
  e.target.disabled = true;
  out.innerHTML = `<p class="muted">Processing…</p>`;
  try {
    const r = await api(`/${cid()}/weeks`, "POST", { grades: await readText(grades), content: await readText(content), exportedAt: $("#exported").value });
    out.innerHTML = stepsHtml(r.steps);
  } catch (err) {
    out.innerHTML = (err.data?.steps ? stepsHtml(err.data.steps) : "") + `<p class="msg err">${esc(err.message)}</p>` +
      (err.data?.leaks?.length ? `<ul class="plain msg err">${err.data.leaks.slice(0, 20).map((l) => `<li>${esc(l.column)}: ${esc(l.value)}</li>`).join("")}</ul>` : "");
  }
  e.target.disabled = false;
}

load();
