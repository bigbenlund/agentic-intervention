#!/usr/bin/env python3
"""Current, lowest-possible and highest-possible course grade for every student at a cutoff.

Deterministic: uses the teacher-confirmed syllabus (category weights, drops, letter scale, late policy)
and the item -> category map. Only what was on record at the cutoff counts.

  graded     score on record                                  counts as scored, in every scenario
  missing    past due, nothing on record                      0, unless the late policy still allows it
  open       not due yet, turned in but ungraded, or late-OK  scored at p in scenario(p)
  expected   items the syllabus promises but the gradebook doesn't list yet: open

scenario(p) is the course grade if every open item earns fraction p of its points:
current = graded work only, best = scenario(1), lowest = scenario(0).
"""
import json
import os

import numpy as np
import pandas as pd


def load_syllabus(course_dir):
    """(syllabus, item_map) if the teacher has confirmed a syllabus, else (None, None)."""
    sp, mp = os.path.join(course_dir, "syllabus.json"), os.path.join(course_dir, "item_map.json")
    if not os.path.exists(sp):
        return None, None
    with open(sp, encoding="utf-8") as f:
        syl = json.load(f)
    if not syl.get("confirmed"):
        return None, None
    item_map = {}
    if os.path.exists(mp):
        with open(mp, encoding="utf-8") as f:
            item_map = json.load(f)
    return syl, item_map


def letter_for(pct, scale):
    for s in sorted(scale, key=lambda s: -s["min"]):
        if pct >= s["min"] - 1e-9:
            return s["letter"]
    return "F"


def pass_min(syl):
    """Lowest acceptable course percent: the syllabus's pass letter, else the lowest letter above F."""
    scale = syl.get("letter_scale") or []
    want = syl.get("pass_letter")
    for s in scale:
        if want and s["letter"] == want:
            return want, float(s["min"])
    passing = [s for s in scale if s["letter"].upper() != "F"]
    if not passing:
        return None, None
    low = min(passing, key=lambda s: s["min"])
    return low["letter"], float(low["min"])


def classify(items, item_map, cutoff, late):
    """One row per (student, mapped item) with state graded / missing / open and points."""
    it = items.copy()
    it["category_syl"] = it["item_name"].map(item_map)
    it = it[it["category_syl"].notna() & (it["max_points"] > 0)].copy()
    it["due"] = pd.to_datetime(it["due_date_iso"], errors="coerce")
    it["sub"] = pd.to_datetime(it["attempt_date_iso"], errors="coerce")
    # Exports can list an item twice for one student; keep the row with a score.
    it = it.sort_values("score", na_position="first").drop_duplicates(["student_id_hash", "item_name"], keep="last")
    on_record_sub = it["sub"].notna() & (it["sub"] <= cutoff)
    after = it["sub"].notna() & (it["sub"] > cutoff)
    past_due = it["due"].notna() & (it["due"] <= cutoff)
    scored = it["score"].notna() & ~after & (it["sub"].notna() | it["due"].isna() | past_due)
    state = pd.Series("open", index=it.index)
    state[scored] = "graded"
    missing = ~scored & past_due & ~on_record_sub
    recoverable = pd.Series(False, index=it.index)
    if late.get("accepted") == "yes":
        window = late.get("window_days")
        age = (cutoff - it["due"]).dt.total_seconds() / 86400
        recoverable = missing & (age <= window if window is not None else True)
    state[missing & ~recoverable] = "missing"
    it["state"] = state
    # Most of an open item a student can still earn: a late item loses the late penalty.
    cap = 1 - (late.get("penalty_pct") or 0) / 100
    it["cap"] = np.where(recoverable, cap, 1.0)
    it["earned"] = np.where(state == "graded", it["score"].clip(lower=0), 0.0)
    return it


def course_grade(cats, weights, drops, p, include_open=True):
    """Weighted percent from per-category item lists [(earned, possible, open_cap)] with open items at p."""
    total = wsum = 0.0
    for c, rows in cats.items():
        pts = [(e + (p * cap * pos if cap is not None else 0), pos) for e, pos, cap in rows
               if include_open or cap is None]
        if not pts:
            if include_open:  # nothing listed yet: unknown work, scored at p
                total += weights[c] * p
                wsum += weights[c]
            continue
        n_drop = drops.get(c, 0)
        if n_drop and len(pts) > n_drop:
            pts = sorted(pts, key=lambda x: x[0] / x[1])[n_drop:]
        pos = sum(x[1] for x in pts)
        if pos <= 0:
            continue
        total += weights[c] * sum(x[0] for x in pts) / pos
        wsum += weights[c]
    return 100 * total / wsum if wsum else np.nan


def needed(cats, weights, drops, target):
    """Smallest average on open work that reaches target percent; 0 if already secured, None if out of reach."""
    lo, hi = 0.0, 1.0
    if course_grade(cats, weights, drops, 1.0) < target - 1e-9:
        return None
    if course_grade(cats, weights, drops, 0.0) >= target - 1e-9:
        return 0.0
    for _ in range(40):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if course_grade(cats, weights, drops, mid) < target else (lo, mid)
    return hi


def compute(items, syl, item_map, cutoff, ids):
    """DataFrame indexed by student with current / lowest / best percent, letters and what's needed."""
    weights = {c["name"]: float(c["weight"]) for c in syl["categories"] if float(c["weight"]) > 0}
    drops = {c["name"]: int(c.get("drop_lowest") or 0) for c in syl["categories"]}
    expected = {c["name"]: c.get("expected_items") for c in syl["categories"]}
    scale = syl.get("letter_scale") or []
    p_letter, p_min = pass_min(syl)
    it = classify(items, {k: v for k, v in item_map.items() if v in weights}, cutoff, syl.get("late_policy") or {})
    listed = it.drop_duplicates("item_name").groupby("category_syl")
    n_listed = listed.size().to_dict()
    mean_pts = listed["max_points"].mean().to_dict()

    rows = []
    for sid in ids:
        mine = it[it["student_id_hash"] == sid]
        cats = {c: [] for c in weights}
        counts = {c: {"graded": 0, "missing": 0, "open": 0} for c in weights}
        for _, r in mine.iterrows():
            cap = None if r["state"] != "open" else float(r["cap"])
            cats[r["category_syl"]].append((float(r["earned"]), float(r["max_points"]), cap))
            counts[r["category_syl"]][r["state"]] += 1
        for c in weights:
            extra = (expected.get(c) or 0) - n_listed.get(c, 0)
            for _ in range(max(0, int(extra))):
                cats[c].append((0.0, float(mean_pts.get(c, 1.0)), 1.0))
                counts[c]["open"] += 1
        current = course_grade(cats, weights, drops, 0.0, include_open=False)
        best, low = course_grade(cats, weights, drops, 1.0), course_grade(cats, weights, drops, 0.0)
        row = {"student_id_hash": sid, "grade_current": current, "grade_best": best, "grade_lowest": low,
               "grade_letter_current": letter_for(current, scale) if pd.notna(current) and scale else None,
               "grade_letter_best": letter_for(best, scale) if scale else None,
               "grade_missing_n": sum(v["missing"] for v in counts.values()),
               "grade_open_n": sum(v["open"] for v in counts.values()),
               "grade_graded_n": sum(v["graded"] for v in counts.values()),
               "grade_categories": json.dumps({c: counts[c] for c in weights})}
        if p_min is not None:
            row["grade_pass_letter"], row["grade_pass_min"] = p_letter, p_min
            row["grade_needed_for_pass"] = needed(cats, weights, drops, p_min)
        for s in scale:
            row[f"grade_needed__{s['letter']}"] = needed(cats, weights, drops, float(s["min"]))
        rows.append(row)
    out = pd.DataFrame(rows).set_index("student_id_hash")
    unmapped = sorted(set(items.loc[items["max_points"] > 0, "item_name"]) - set(item_map))
    info = {"pass_letter": p_letter, "pass_min": p_min, "unmapped_items": unmapped,
            "late_policy": syl.get("late_policy"), "categories": weights}
    return out, info


def describe(r):
    """Plain-language grade lines for the report writer."""
    lines = []
    if pd.notna(r.get("grade_current")):
        lines.append(f"current grade on work graded so far: {r['grade_current']:.0f}%")
    lines.append(f"best grade still possible: {r['grade_best']:.0f}%"
                 + (f" ({r['grade_letter_best']})" if r.get("grade_letter_best") else ""))
    if r.get("grade_pass_letter"):
        need = r.get("grade_needed_for_pass")
        if need is None or (isinstance(need, float) and np.isnan(need)):
            lines.append(f"can no longer reach {r['grade_pass_letter']} ({r['grade_pass_min']:.0f}%), the grade the syllabus requires")
        elif need > 0:
            lines.append(f"needs an average of {need * 100:.0f}% on the remaining work to reach {r['grade_pass_letter']}")
        else:
            lines.append(f"has already secured at least {r['grade_pass_letter']}")
    return lines
