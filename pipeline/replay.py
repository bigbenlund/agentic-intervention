#!/usr/bin/env python3
"""Replay a finished course week by week, building history.csv and a snapshot for every week.

Use it to (1) give the agent a realistic history before writing a report for a past week, and
(2) backtest: with --backtest the final grade (target_weighted_percent in students_wide.csv) is
read ONLY to score how well each week's list anticipated the class's bottom quarter. The
snapshots themselves never see the final grade.

Usage:
  python replay.py --course-dir datasets/my_course --out-dir reports/my_course [--until 2026-03-08] [--backtest]
"""
import argparse
import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from snapshot import load_config, prepare, run_week, term_bounds, week_settings, CONFIG_PATH  # noqa: E402


def week_ends(course_dir, cfg, ends_on="Sunday", until=None):
    _, g, ct, _ = prepare(course_dir, cfg)
    start, end = term_bounds(g, ct, ends_on)
    first_end = start + pd.Timedelta(days=6)
    last = pd.Timestamp(until) if until else end + pd.Timedelta(days=6)
    return list(pd.date_range(first_end, last, freq="7D"))


def auc(labels, scores):
    """Mann-Whitney AUC: chance a bottom-quarter student outranks another student."""
    d = pd.DataFrame({"y": labels, "s": scores}).dropna()
    pos, neg = int(d["y"].sum()), int((~d["y"].astype(bool)).sum())
    if pos == 0 or neg == 0:
        return float("nan")
    r = d["s"].rank()
    return float((r[d["y"].astype(bool)].sum() - pos * (pos + 1) / 2) / (pos * neg))


def backtest(course_dir, out_dir):
    wide = pd.read_csv(os.path.join(course_dir, "students_wide.csv"))
    hist = pd.read_csv(os.path.join(out_dir, "history.csv"))
    rows = []
    for wk, h in hist.groupby("week_end"):
        h = h[~h["no_activity"].astype(bool)].merge(
            wide[["student_id_hash", "target_weighted_percent"]], on="student_id_hash", how="left")
        h = h[h["target_weighted_percent"].notna() & h["risk_score"].notna()]
        if len(h) < 4:
            continue
        k = max(2, round(len(h) * 0.25))
        y = h["target_weighted_percent"].rank(method="first") <= k
        listed = h["tier"].isin(["priority", "watch", "options"])
        rows.append({
            "week_end": wk, "week": int(h["week_number"].iloc[0]), "students": len(h), "bottom_quarter": k,
            "auc": round(auc(y, h["risk_score"]), 2),
            "listed": int(listed.sum()),
            "listed_in_bottom_q": int((listed & y).sum()),
            "bottom_q_recall": round((listed & y).sum() / k, 2),
            "list_precision": round((listed & y).sum() / listed.sum(), 2) if listed.sum() else None,
        })
    bt = pd.DataFrame(rows)
    bt.to_csv(os.path.join(out_dir, "backtest.csv"), index=False)
    return bt


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--course-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--until", help="stop after this week end (YYYY-MM-DD); default = end of term")
    ap.add_argument("--backtest", action="store_true")
    ap.add_argument("--week-ends-on", help="weekday the weeks end on (default from config: Sunday)")
    ap.add_argument("--cutoff-time", help="time of day each week closes, HH:MM[:SS] (default 23:59:59)")
    ap.add_argument("--grace-hours", type=float, help="hours after a deadline before work counts as missing (default 0)")
    ap.add_argument("--config", default=CONFIG_PATH)
    a = ap.parse_args()
    cfg = load_config(a.config)
    week = week_settings(cfg, a.week_ends_on, a.cutoff_time, a.grace_hours)
    print(f"weeks end {week['ends_on']} {week['cutoff_time']}, grace {week['grace_hours']:g} h")
    hist = os.path.join(a.out_dir, "history.csv")
    if os.path.exists(hist):
        os.remove(hist)  # replay rebuilds memory from scratch so trends stay in time order
    for we in week_ends(a.course_dir, cfg, week["ends_on"], a.until):
        snap, _ = run_week(a.course_dir, we, a.out_dir, cfg, replay=True, week=week)
        print(f"week {snap['week_number']:>2} {snap['week_end']}: priority {len(snap['priority'])}, "
              f"watch {len(snap['watch'])}, slipping {len(snap['slipping'])}, cleared {len(snap['cleared'])}, "
              f"signals {list(snap['signals_used_with_weights'])}")
    if a.backtest:
        print("\nBacktest against the final-grade bottom quarter (evaluation only):")
        print(backtest(a.course_dir, a.out_dir).to_string(index=False))


if __name__ == "__main__":
    sys.exit(main())
