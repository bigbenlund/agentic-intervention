// Stands in for the Agent SDK's query(): answers by schema, records every call's options and prompt.
export function fakeAgent({ syllabus, itemCategories = {}, report } = {}) {
  const calls = [], fake = { calls };
  async function* query({ prompt, options }) {
    calls.push({ prompt, options });
    const req = options.outputFormat.schema.required;
    let out;
    if (req.includes("categories")) out = syllabus;
    else if (req.includes("items")) {
      const names = [...prompt.matchAll(/^\d+\. (.*?) \| gradebook category/gm)].map((m) => m[1]);
      out = { items: names.map((item) => ({ item, category: itemCategories[item] ?? null })) };
    } else if (req.includes("students")) {
      // Flags whoever has the most work not turned in; "detect" can override to misbehave.
      const all = [...prompt.matchAll(/^([0-9a-f]{8})\n[\s\S]*?so far: (\d+) of/gm)].map((m) => ({ id: m[1], missing: Number(m[2]) })).sort((a, b) => b.missing - a.missing);
      out = { students: all.map(({ id, missing }, n) => ({ id, decision: n < 2 ? "reach_out" : n < 4 ? "keep_an_eye_on" : "not_flagged", reason: n < 4 ? `Hasn't turned in ${missing} assignments.` : "" })) };
      if (fake.detect) out = fake.detect(out);
    } else out = report ? report(JSON.parse(prompt.match(/<week>\n([\s\S]*?)\n<\/week>/)[1])) : defaultReport(JSON.parse(prompt.match(/<week>\n([\s\S]*?)\n<\/week>/)[1]));
    yield { type: "result", subtype: "success", modelUsage: { "claude-sonnet-5": {} }, structured_output: out, session_id: "fake" };
  }
  fake.query = query;
  return fake;
}

export function defaultReport(week) {
  const line = (e) => `**${e.id}**: ${(e.signals_in_worst_quartile[0]?.text ?? "slightly behind in several areas")}.${e.grade ? " " + e.grade.text.join("; ") + "." : ""}`;
  const report = [
    `# Week ${week.week_number} check-in: ${week.course_title}`,
    "## This week in brief", `- ${week.priority.length} students to reach out to.`,
    `## Reach out this week (${week.priority.length})`, ...week.priority.map(line), "**Suggested:** a short check-in message.",
    `## Discuss options (${week.options.length})`, ...week.options.map(line),
    `## Keep an eye on (${week.watch.length})`, ...week.watch.map(line),
    `## Early warning signs (${week.slipping.length})`, ...(week.slipping.length ? week.slipping.map(line) : ["No one this week."]),
    "## Improving", "No one this week.", "## Whole-class patterns", "Nothing unusual.",
    "## About this report", week.caveats[0] ?? "Nothing unusual this week.",
  ].join("\n\n");
  return {
    report,
    notes: `## Week ${week.week_number} (${week.week_end})\n- [ ] follow up on ${week.priority.map((e) => e.id).join(", ") || "nobody"}`,
    outreach: [...week.priority, ...week.options].map((e) => ({ id: e.id, subject: "Checking in", body: "Hi {{first_name}},\n\nI noticed some work isn't in yet. Can we meet this week?\n\n{{instructor}}" })),
  };
}

export const SAMPLE_SYLLABUS = {
  categories: [["Participation", 10], ["Homework", 20], ["Labs", 20], ["Quizzes", 10], ["Midterm exam", 20], ["Final exam", 20]]
    .map(([name, weight]) => ({ name, weight, drop_lowest: 0, expected_items: null })),
  letter_scale: [["A", 90], ["B", 80], ["C", 70], ["D", 60]].map(([letter, min]) => ({ letter, min })),
  pass_letter: "C",
  late_policy: { accepted: "yes", penalty_pct: 10, window_days: 7 },
  uncertain: [],
};
