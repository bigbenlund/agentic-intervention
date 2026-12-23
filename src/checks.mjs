// Deterministic checks around every agent call. Failures block the output; warnings are shown to the teacher.
import { findLeaks } from "./anonymize.mjs";

const PID = /\b[0-9a-f]{8}\b/g;
const BANNED = /\b(percentiles?|quartiles?|medians?|risk scores?|signals?|snapshots?|cutoffs?|replays?|failing|at risk of failing)\b/gi;
const HEADINGS = ["## This week in brief", "## Reach out this week", "## Keep an eye on", "## Early warning signs", "## About this report"];

// Before anything goes to an agent. Names, emails and IDs only: bare first names are ordinary words in prose.
export function preflight(texts, roster) {
  const leaks = texts.flatMap((t) => findLeaks(String(t ?? ""), roster, { firstNames: false, zones: false }));
  return { ok: !leaks.length, failures: leaks.length ? [`${leaks.length} identifier(s) found in what would be sent to the agent.`] : [] };
}

export function checkReport(out, snapshot, roster) {
  const failures = [], warnings = [];
  const known = new Set([
    ...["priority", "watch", "options", "slipping", "cleared"].flatMap((k) => (snapshot[k] ?? []).map((e) => e.id)),
    ...(snapshot.no_activity ?? []),
  ]);
  const all = [out.report, out.notes, ...out.outreach.flatMap((o) => [o.subject, o.body])].join("\n");
  if (findLeaks(all, roster, { firstNames: false, zones: false }).length) failures.push("The agent's text contains a student or teacher identifier.");
  const unknown = [...new Set(all.match(PID) ?? [])].filter((id) => !known.has(id) && /\d/.test(id) && /[a-f]/.test(id));
  if (unknown.length) failures.push(`The report names student IDs that aren't in this week's data: ${unknown.join(", ")}.`);
  if (!out.report.trim()) failures.push("The report is empty.");

  const LIST = { priority: "Reach out", options: "Discuss options", watch: "Keep an eye on" };
  for (const k of Object.keys(LIST)) {
    const missing = (snapshot[k] ?? []).map((e) => e.id).filter((id) => !out.report.includes(id));
    if (missing.length) warnings.push(`${missing.length} student(s) on the ${LIST[k]} list aren't in the report: ${missing.join(", ")}.`);
  }
  for (const h of HEADINGS) if (!out.report.includes(h)) warnings.push(`Missing section "${h.slice(3)}".`);
  const banned = [...new Set((out.report.match(BANNED) ?? []).map((w) => w.toLowerCase()))];
  if (banned.length) warnings.push(`Uses terms the instructor shouldn't need to decode: ${banned.join(", ")}.`);
  const words = out.report.split(/\s+/).length;
  if (words > 700) warnings.push(`The report is ${words} words; aim for about 500.`);

  const priority = new Set([...(snapshot.priority ?? []), ...(snapshot.options ?? [])].map((e) => e.id));
  const drafts = out.outreach.filter((o) => priority.has(o.id));
  const noDraft = [...priority].filter((id) => !drafts.some((o) => o.id === id));
  if (noDraft.length) warnings.push(`No outreach draft for ${noDraft.join(", ")}.`);
  for (const o of drafts) {
    if (!o.body.includes("{{first_name}}")) warnings.push(`The draft for ${o.id} doesn't use the student's name.`);
    if ((o.body.match(PID) ?? []).length) failures.push(`The draft for ${o.id} contains a student ID.`);
  }
  return { ok: !failures.length, failures, warnings, outreach: drafts };
}

// The agent must decide on every active student exactly once. Anything incomplete fails, and the rules' lists are used instead.
export function checkDecisions(out, activeIds, roster) {
  const failures = [], warnings = [];
  const ids = out.students.map((s) => s.id), active = new Set(activeIds);
  const missing = activeIds.filter((id) => !ids.includes(id));
  const unknown = ids.filter((id) => !active.has(id));
  if (missing.length) failures.push(`The agent skipped ${missing.length} student(s).`);
  if (unknown.length) failures.push(`The agent named ${unknown.length} student(s) not in this week's data.`);
  if (new Set(ids).size !== ids.length) failures.push("The agent decided on a student twice.");
  const flagged = out.students.filter((s) => s.decision !== "not_flagged");
  if (flagged.some((s) => !s.reason.trim())) failures.push("The agent flagged a student without a reason.");
  const reasons = out.students.map((s) => s.reason).join("\n");
  if (reasons.match(PID)?.some((id) => active.has(id))) failures.push("A reason names a student ID.");
  if (findLeaks(reasons, roster, { firstNames: false, zones: false }).length) failures.push("A reason contains a student or teacher identifier.");
  if (flagged.length > activeIds.length / 2) warnings.push(`The agent flagged ${flagged.length} of ${activeIds.length} students.`);
  return { ok: !failures.length, failures, warnings };
}
