#!/usr/bin/env python3
"""Bundle every course's weekly snapshots, reports and history into one self-contained HTML viewer.

Reads reports/<course_id>/<week_end>/snapshot.json (+ report.md if written) and
reports/<course_id>/history.csv, and writes a single HTML file with the data embedded, so it
opens straight from disk (no server, nothing uploaded). Backtest files are deliberately left
out: they use final grades and are for evaluation, not for the instructor.

Usage:
  python build_dashboard.py --reports-dir reports --out reports/dashboard.html
"""
import argparse
import glob
import json
import os
import sys
from datetime import datetime

import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, "dashboard_template.html")

HIST_COLS = ["tier", "status", "risk_pct", "n_worst_signals", "missing_n", "items_due", "missing_this_week",
             "content_opened_this_week", "active_days_this_week", "weeks_listed_streak"]


def num(v, nd=2):
    if v is None or (isinstance(v, float) and pd.isna(v)):
        return None
    return round(float(v), nd)


def course_payload(cdir):
    course_id = os.path.basename(os.path.normpath(cdir))
    weeks = []
    for snap_path in sorted(glob.glob(os.path.join(cdir, "*", "snapshot.json"))):
        with open(snap_path, encoding="utf-8") as f:
            s = json.load(f)
        rpt = os.path.join(os.path.dirname(snap_path), "report.md")
        report_md = open(rpt, encoding="utf-8").read() if os.path.exists(rpt) else None
        extra = {}
        for name in ("outreach", "checks", "decisions"):
            pth = os.path.join(os.path.dirname(snap_path), f"{name}.json")
            if os.path.exists(pth):
                with open(pth, encoding="utf-8") as f:
                    extra[name] = json.load(f)
        weeks.append({
            "week_end": s["week_end"], "week_start": s["week_start"], "week_number": s["week_number"],
            "replay_mode": s.get("replay_mode", False),
            "week_definition": s.get("week_definition"),
            "coverage": s["data_coverage"],
            "signals_used": s["signals_used_with_weights"], "signals_skipped": s["signals_skipped"],
            "class": s["class_summary"],
            "priority": s["priority"], "watch": s["watch"], "options": s.get("options", []), "slipping": s["slipping"],
            "cleared": s["cleared"], "no_activity": s["no_activity"],
            "caveats": s["caveats"], "report_md": report_md,
            "grade_summary": s.get("grade_summary"), "backfilled": s.get("backfilled", False),
            "outreach": extra.get("outreach", []), "checks": extra.get("checks"), "decided_by": s.get("decided_by", "rules"),
            "rules_only": s.get("rules_only", []), "detect_failures": (extra.get("decisions") or {}).get("failures", []),
        })
    if not weeks:
        return None
    weeks.sort(key=lambda w: w["week_end"])

    students = {}
    hist_path = os.path.join(cdir, "history.csv")
    if os.path.exists(hist_path):
        h = pd.read_csv(hist_path)
        h["id"] = h["student_id_hash"].astype(str).str[:8]
        h["status"] = h["status"].fillna("")
        week_index = {w["week_end"]: i for i, w in enumerate(weeks)}
        for sid, g in h.groupby("id"):
            rows = [None] * len(weeks)
            for _, r in g.iterrows():
                i = week_index.get(str(r["week_end"]))
                if i is None:
                    continue
                rows[i] = {
                    "tier": r["tier"], "status": r["status"], "risk": num(r["risk_pct"]),
                    "worst": int(r["n_worst_signals"]) if pd.notna(r["n_worst_signals"]) else 0,
                    "missing": int(r["missing_n"]), "due": int(r["items_due"]),
                    "missing_wk": int(r["missing_this_week"]),
                    "opened_wk": int(r["content_opened_this_week"]), "active_wk": int(r["active_days_this_week"]),
                    "streak": int(r["weeks_listed_streak"]) if pd.notna(r["weeks_listed_streak"]) else 0,
                    "rules": r["rules_tier"] if isinstance(r.get("rules_tier"), str) else r["tier"],
                    "g_now": num(r.get("grade_current"), 1), "g_best": num(r.get("grade_best"), 1),
                    "g_need": num(r.get("grade_needed_for_pass"), 3), "g_flag": r.get("grade_flag") if isinstance(r.get("grade_flag"), str) else "",
                }
            students[sid] = rows

    title = course_id
    cpath = os.path.join(cdir, "course.json")
    if os.path.exists(cpath):
        with open(cpath, encoding="utf-8") as f:
            title = json.load(f).get("title") or course_id
    return {"course_id": course_id, "title": title, "weeks": weeks, "students": students,
            "n_students": weeks[-1]["coverage"].get("students_in_tables")}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--reports-dir", default="reports")
    ap.add_argument("--out", default=None, help="output HTML (default <reports-dir>/dashboard.html)")
    a = ap.parse_args()
    out = a.out or os.path.join(a.reports_dir, "dashboard.html")

    courses = []
    for cdir in sorted(glob.glob(os.path.join(a.reports_dir, "*"))):
        if os.path.isdir(cdir):
            c = course_payload(cdir)
            if c:
                courses.append(c)
    if not courses:
        sys.exit(f"no snapshots found under {a.reports_dir}")

    data = {"generated_at": datetime.now().isoformat(timespec="minutes"), "courses": courses}
    blob = json.dumps(data, separators=(",", ":"), ensure_ascii=False).replace("<", "\\u003c")
    with open(TEMPLATE, encoding="utf-8") as f:
        html = f.read()
    if "/*__DATA__*/null" not in html:
        sys.exit("template is missing the /*__DATA__*/null placeholder")
    html = html.replace("/*__DATA__*/null", blob)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    n_rep = sum(1 for c in courses for w in c["weeks"] if w["report_md"])
    print(f"wrote {out}: {len(courses)} courses, {sum(len(c['weeks']) for c in courses)} weeks, {n_rep} written reports")


if __name__ == "__main__":
    main()
