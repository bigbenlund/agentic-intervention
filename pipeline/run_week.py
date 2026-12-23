#!/usr/bin/env python3
"""Build the snapshot for one live weekly export, backfilling earlier weeks that have no snapshot yet.

Usage:
  python pipeline/run_week.py --course-dir data/anon/<cid> --out-dir data/reports/<cid> --cutoff 2026-03-09T09:00
Prints one JSON line: {"week_end": ..., "week_dir": ..., "backfilled": [...]}.
"""
import argparse
import json
import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from snapshot import DAYS, day_index, load_config, run_week, week_settings  # noqa: E402
from replay import week_ends  # noqa: E402


def last_week_end(cutoff, ends_on):
    d = cutoff.normalize()
    return d - pd.Timedelta(days=(d.weekday() - day_index(ends_on)) % 7)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--course-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--cutoff", required=True, help="export time, e.g. 2026-03-09T09:00")
    ap.add_argument("--week-end", help="defaults to the last week end on or before the cutoff")
    ap.add_argument("--decisions", help="JSON file with the agent's lists; without it the rules decide")
    a = ap.parse_args()
    decisions = None
    if a.decisions:
        with open(a.decisions, encoding="utf-8") as f:
            decisions = json.load(f)["students"]
    cfg = load_config()
    week = week_settings(cfg)
    cutoff = pd.Timestamp(a.cutoff)
    week_end = pd.Timestamp(a.week_end) if a.week_end else last_week_end(cutoff, week["ends_on"])

    hist = os.path.join(a.out_dir, "history.csv")
    done = set(pd.read_csv(hist)["week_end"].astype(str)) if os.path.exists(hist) else set()
    backfilled = []
    for we in week_ends(a.course_dir, cfg, week["ends_on"], until=week_end - pd.Timedelta(days=1)):
        key = we.strftime("%Y-%m-%d")
        if key not in done and we < week_end:
            run_week(a.course_dir, we, a.out_dir, cfg, week=week, backfill=True)
            backfilled.append(key)
    snap, wdir = run_week(a.course_dir, week_end, a.out_dir, cfg, cutoff=cutoff, week=week, decisions=decisions)
    print(json.dumps({"week_end": snap["week_end"], "week_dir": wdir, "backfilled": backfilled}))


if __name__ == "__main__":
    main()
