#!/usr/bin/env python3
"""The text the detection agent reads for one week: every active student's weekly history and item results.

Pseudonyms only, built from the anonymized tables and history.csv, using only what was on record at the cutoff.
The rules' lists are left out unless --rules is given, so the agent judges from the data.

Usage:
  python pipeline/review_payload.py --course-dir data/anon/<cid> --out-dir data/reports/<cid> --week-end 2026-03-08
"""
import argparse
import json
import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import grade_bounds as gb  # noqa: E402
from snapshot import read_csv, short  # noqa: E402

LIST_NAME = {"priority": "Reach out", "watch": "Keep an eye on", "options": "Discuss options", "none": "not listed"}


def n(v, digits=0):
    return "?" if v is None or pd.isna(v) else f"{float(v):.{digits}f}"


def build(course_dir, out_dir, week_end, rules=False):
    hist = pd.read_csv(os.path.join(out_dir, "history.csv"))
    hist["week_end"] = hist["week_end"].astype(str)
    hist = hist[hist["week_end"] <= week_end].sort_values("week_end")
    with open(os.path.join(out_dir, week_end, "snapshot.json"), encoding="utf-8") as f:
        snap = json.load(f)
    now = hist[(hist["week_end"] == week_end) & ~hist["no_activity"].astype(bool)].sort_values("student_id_hash")
    cutoff = pd.Timestamp(snap["week_definition"]["data_cutoff"])

    lines = [f"Week {snap['week_number']}, ending {week_end}. {len(now)} active students."]
    results = {}
    syl, item_map = gb.load_syllabus(course_dir)
    if syl:
        weights = {c["name"]: float(c["weight"]) for c in syl["categories"]}
        letter, minimum = gb.pass_min(syl)
        lines.append(f"Required grade: {letter} ({n(minimum)}%). Category weights: " + "; ".join(f"{k} {v:g}%" for k, v in weights.items()))
        items = read_csv(os.path.join(course_dir, "student_items_long.csv"))
        it = gb.classify(items, {k: v for k, v in item_map.items() if v in weights}, cutoff, syl.get("late_policy") or {})
        it = it[(it["state"] == "graded") | (it["due"] <= cutoff)]
        listing = it.sort_values("due").drop_duplicates("item_name")
        code = {name: f"A{i + 1}" for i, name in enumerate(listing["item_name"])}
        lines.append("\nAssignments due or graded so far (code | name | category | points | due):")
        for _, r in listing.iterrows():
            due = r["due"].strftime("%d %b") if pd.notna(r["due"]) else "none"
            lines.append(f"{code[r['item_name']]} | {r['item_name'][:90]} | {r['category_syl']} | {r['max_points']:g} | {due}")
        for sid, g in it.groupby("student_id_hash"):
            out = []
            for _, r in g.sort_values("due").iterrows():
                late = pd.to_numeric(r.get("days_offset"), errors="coerce")
                val = f"{r['earned']:g}/{r['max_points']:g}" if r["state"] == "graded" else "NOT IN" if r["state"] == "missing" else "ungraded"
                if r["state"] == "graded" and pd.notna(late) and late > 0.04:
                    val += f" ({late:.0f}d late)" if late >= 1 else " (late)"
                out.append(f"{code[r['item_name']]} {val}")
            results[sid] = ", ".join(out)

    lines.append("\nStudents. Weekly series run from week 1 to this week.")
    for _, r in now.iterrows():
        sid = r["student_id_hash"]
        h = hist[hist["student_id_hash"] == sid]
        series = lambda c: " ".join(n(v) for v in h[c])
        lines.append(f"\n{short(sid)}")
        if rules:
            streak = f", listed {int(r['weeks_listed_streak'])} weeks in a row" if r["weeks_listed_streak"] > 1 else ""
            lines.append(f"  rules: {LIST_NAME.get(r['tier'], r['tier'])}{streak}; further behind than {n(r['risk_pct'] * 100)}% of the class")
        if "grade_best" in r and pd.notna(r["grade_best"]):
            need = r.get("grade_needed_for_pass")
            lines.append(f"  grade: now {n(r['grade_current'])}%, best possible {n(r['grade_best'])}%, "
                         + ("required grade out of reach" if pd.isna(need) else f"needs {n(need * 100)}% average on remaining work"))
        lines.append(f"  so far: {int(r['missing_n'])} of {int(r['items_due'])} not turned in, {int(r['late_n'])} of {int(r['submitted_n'])} late, "
                     f"turned in {n(r['mean_days_before_due'], 1)} days early on average, {int(r['disc_missed_n'])} of {int(r['disc_due'])} discussions missed, "
                     f"last opened material {n(r['days_since_last_open'])} days ago")
        lines.append(f"  not turned in by week: {series('missing_this_week')} | material opened by week: {series('content_opened_this_week')} | active days by week: {series('active_days_this_week')}")
        if sid in results:
            lines.append(f"  results: {results[sid]}")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--course-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--week-end", required=True)
    ap.add_argument("--rules", action="store_true")
    a = ap.parse_args()
    print(build(a.course_dir, a.out_dir, a.week_end, rules=a.rules))


if __name__ == "__main__":
    main()
