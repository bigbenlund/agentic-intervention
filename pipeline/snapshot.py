#!/usr/bin/env python3
"""Build one week's peer-relative snapshot for one course and update its history.

Reads the anonymised course tables (student_items_long.csv, student_content_long.csv),
computes each student's behaviour as of the end of the week using only what was visible
by then, ranks every signal within the class, scores risk, compares against earlier weeks
in history.csv, and writes:

  <out-dir>/history.csv               one row per student per week (the agent's numeric memory)
  <out-dir>/<week-end>/snapshot.json  everything the report writer needs, numbers pre-computed
  <out-dir>/<week-end>/students.csv   full per-student table for the week

Usage:
  python snapshot.py --course-dir datasets/my_course --week-end 2026-03-08 --out-dir reports/my_course
"""
import argparse
import json
import os
import sys
from datetime import datetime

import numpy as np
import pandas as pd

import grade_bounds as gb

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")
LISTED = ("priority", "watch", "options")


# ----------------------------------------------------------------------------- loading
def read_csv(path):
    for enc in ("utf-8", "cp1252", "latin-1"):
        try:
            return pd.read_csv(path, encoding=enc)
        except UnicodeDecodeError:
            continue
    raise ValueError(f"cannot decode {path}")


def load_config(path=CONFIG_PATH):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def short(h):
    return str(h)[:8]


def prepare(course_dir, cfg):
    """Load and clean one course. Returns (student ids, graded items, content, metadata)."""
    items = read_csv(os.path.join(course_dir, "student_items_long.csv"))
    content = read_csv(os.path.join(course_dir, "student_content_long.csv"))
    ids = sorted(set(items["student_id_hash"]) | set(content["student_id_hash"]))

    it = items.copy()
    it["due"] = pd.to_datetime(it["due_date_iso"], errors="coerce")
    it["submitted_at"] = pd.to_datetime(it["attempt_date_iso"], errors="coerce")
    it["days_offset"] = pd.to_numeric(it["days_offset"], errors="coerce")
    name = it["item_name"].astype(str)
    pattern = "|".join(cfg["exclude_item_patterns"])
    keep = (it["max_points"] > 0) & it["due"].notna() & it["category"].notna() \
        & ~name.str.contains(pattern, case=False, regex=True)
    _, item_map = gb.load_syllabus(course_dir)
    if item_map:
        # The confirmed syllabus map decides: mapped items count, items mapped to nothing (extra credit,
        # surveys) don't, and items it hasn't seen yet fall back to the rule above.
        mapped = name.map(item_map)
        known = name.isin(list(item_map))
        keep = (it["max_points"] > 0) & it["due"].notna() & ((known & mapped.notna()) | (~known & keep))
        it["category"] = mapped.where(known & mapped.notna(), it["category"])
    g = it[keep].drop_duplicates(["student_id_hash", "item_name"]).copy()
    g["pct"] = g["score"] / g["max_points"] * 100
    g["is_discussion"] = g["category"].astype(str).str.contains(
        cfg["discussion_category_pattern"], case=False, regex=True)

    ct = content.copy()
    ct["ts"] = pd.to_datetime(ct["timestamp_iso"], errors="coerce")

    per_item_due = g.drop_duplicates("item_name")["due"].dt.date
    top_share = per_item_due.value_counts(normalize=True).iloc[0] if len(per_item_due) else 0.0
    meta = {
        "students_in_tables": len(ids),
        "graded_items_total": int(g["item_name"].nunique()),
        "discussion_items_total": int(g.loc[g["is_discussion"], "item_name"].nunique()),
        "content_items_total": int(ct["name"].nunique()),
        "has_submission_times": bool(g["submitted_at"].notna().any()),
        "has_content_times": bool(ct["ts"].notna().any()),
        "due_dates_bulk_set": bool(len(per_item_due) > 3 and top_share > 0.8),
    }
    return ids, g, ct, meta


DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]


def day_index(name):
    for i, d in enumerate(DAYS):
        if d.lower().startswith(str(name).strip().lower()[:3]):
            return i
    raise ValueError(f"unknown weekday {name!r}; use one of {', '.join(DAYS)}")


def week_settings(cfg, ends_on=None, cutoff_time=None, grace_hours=None):
    """Config 'week' block with any command-line overrides applied."""
    w = {"ends_on": "Sunday", "cutoff_time": "23:59:59", "grace_hours": 0, **cfg.get("week", {})}
    if ends_on is not None:
        w["ends_on"] = ends_on
    if cutoff_time is not None:
        w["cutoff_time"] = cutoff_time
    if grace_hours is not None:
        w["grace_hours"] = grace_hours
    w["ends_on"] = DAYS[day_index(w["ends_on"])]
    w["grace_hours"] = float(w["grace_hours"])
    pd.Timedelta(w["cutoff_time"])  # validate HH:MM[:SS]
    return w


def term_bounds(g, ct, ends_on="Sunday"):
    """First day of week 1 (the day after `ends_on`, on or before the first activity) and the last activity."""
    starts = [x for x in (ct["ts"].min(), g["due"].min()) if pd.notna(x)]
    ends = [x for x in (ct["ts"].max(), g["due"].max()) if pd.notna(x)]
    start = min(starts).normalize()
    first_day = (day_index(ends_on) + 1) % 7
    start -= pd.Timedelta(days=(start.weekday() - first_day) % 7)
    return start, max(ends)


def deadline_alignment(g, week_end, cutoff):
    """Share of deadlines that fall on the day after the week end but after the cutoff: those are
    reported a week late. Returns (share, weekday name)."""
    nxt = week_end + pd.Timedelta(days=1)
    per_item = g.drop_duplicates("item_name")["due"].dropna()
    if not len(per_item):
        return 0.0, DAYS[nxt.weekday()]
    late_side = (per_item.dt.weekday == nxt.weekday()) & \
        ((per_item - per_item.dt.normalize()) > max(cutoff - nxt, pd.Timedelta(0)))
    return float(late_side.mean()), DAYS[nxt.weekday()]


# ----------------------------------------------------------------------------- features
def compute_features(ids, g, ct, cutoff, grace_hours=0):
    """Per-student behaviour using only what was on record at `cutoff`.

    Assignments are judged at `due_cutoff` = cutoff - grace_hours: an assignment counts as due
    (and can be missing) only once its deadline is at least `grace_hours` old. The 7-day
    "this week" window for assignments shifts with it, so every assignment lands in exactly
    one week. Content activity always uses the real cutoff.
    """
    due_cut = cutoff - pd.Timedelta(hours=grace_hours)
    ws_due = due_cut - pd.Timedelta(days=7)
    ws = cutoff - pd.Timedelta(days=7)
    pre = g[g["due"] <= due_cut].copy()
    # A submission only counts if it happened by the cutoff. The tables come from a later export, so a
    # timestamp after the cutoff means the work was NOT on record yet: missing, and its score not yet earned.
    has_ts = pre["submitted_at"].notna()
    on_record = has_ts & (pre["submitted_at"] <= cutoff)
    after_cutoff = has_ts & ~on_record
    # missing = submitted after the cutoff, or (no timestamp at all) no positive score
    pre["missing"] = after_cutoff | (~has_ts & (pre["score"].isna() | (pre["score"] == 0)))
    pre["pct0"] = pre["pct"].where(~after_cutoff, 0).fillna(0)
    grp = pre.groupby("item_name")["pct0"]
    pre["z"] = ((pre["pct0"] - grp.transform("mean")) / grp.transform("std", ddof=0).replace(0, np.nan)).fillna(0)
    pre["scored_pos"] = (pre["score"] > 0) & ~after_cutoff
    pre["late"] = pre["days_offset"] > 0
    nd, dd = pre[~pre["is_discussion"]], pre[pre["is_discussion"]]
    nd_wk = nd[nd["due"] > ws_due]
    sub = pre[on_record]
    c = ct[ct["ts"] <= cutoff].assign(day=lambda d: d["ts"].dt.date)
    cw = c[c["ts"] > ws]

    F = pd.DataFrame(index=pd.Index(ids, name="student_id_hash"))
    by = lambda d: d.groupby("student_id_hash")
    F["items_due"] = by(nd).size()
    F["missing_n"] = by(nd)["missing"].sum()
    F["items_due_this_week"] = by(nd_wk).size()
    F["missing_this_week"] = by(nd_wk)["missing"].sum()
    F["disc_due"] = by(dd).size()
    F["disc_missed_n"] = by(dd)["missing"].sum()
    F["submitted_n"] = by(sub).size()
    F["late_n"] = by(sub)["late"].sum()
    F["mean_days_before_due"] = -by(sub)["days_offset"].mean()
    F["scored_n"] = by(pre)["scored_pos"].sum()
    F["grade_standing_z"] = by(pre)["z"].mean()
    F["mean_pct_so_far"] = by(pre)["pct0"].mean()
    F["content_opened"] = by(c).size()
    F["content_opened_this_week"] = by(cw).size()
    F["active_days"] = by(c)["day"].nunique()
    F["active_days_this_week"] = by(cw)["day"].nunique()
    F["days_since_last_open"] = (cutoff - by(c)["ts"].max()).dt.days

    counts = ["items_due", "missing_n", "items_due_this_week", "missing_this_week", "disc_due", "disc_missed_n",
              "submitted_n", "late_n", "scored_n", "content_opened", "content_opened_this_week",
              "active_days", "active_days_this_week"]
    F[counts] = F[counts].fillna(0).astype(int)
    F["missing_rate"] = F["missing_n"] / F["items_due"].replace(0, np.nan)
    F["disc_missed_rate"] = F["disc_missed_n"] / F["disc_due"].replace(0, np.nan)
    F["late_rate"] = F["late_n"] / F["submitted_n"].replace(0, np.nan)
    F["no_activity"] = (F["content_opened"] == 0) & (F["submitted_n"] == 0) & (F["scored_n"] == 0)

    coverage = {
        "graded_items_due_so_far": int(nd["item_name"].nunique()),
        "graded_items_due_this_week": int(nd_wk["item_name"].nunique()),
        "discussions_due_so_far": int(dd["item_name"].nunique()),
        "items_with_submission_times_so_far": int(sub["item_name"].nunique()),
        "content_opens_so_far": int(len(c)),
        "submissions_after_cutoff_not_counted": int(after_cutoff.sum()),
        "assignments_within_grace_not_yet_counted": int(
            g[(g["due"] > due_cut) & (g["due"] <= cutoff)]["item_name"].nunique()),
    }
    # class-wide problems: an assignment due this week that many students missed
    issues = []
    if len(nd_wk):
        share = nd_wk.groupby("item_name")["missing"].mean()
        for item, s in share.items():
            issues.append({"item": item, "missing_share": round(float(s), 2),
                           "due": str(nd_wk.loc[nd_wk["item_name"] == item, "due"].iloc[0])})
    return F, coverage, issues


# ----------------------------------------------------------------------------- scoring
def score(F, coverage, meta, cfg):
    active = F[~F["no_activity"]]
    used, skipped, pcts = {}, {}, {}
    available = {
        "graded_items": coverage["graded_items_due_so_far"],
        "submission_times": coverage["items_with_submission_times_so_far"] if meta["has_submission_times"] else -1,
        "discussions": coverage["discussions_due_so_far"],
        "content": coverage["content_opens_so_far"] if meta["has_content_times"] else -1,
    }
    for name, s in cfg["signals"].items():
        n = available[s["needs"]]
        if n < 0:
            skipped[name] = "this course doesn't record it"
            continue
        if n < max(s["min_items"], 1):
            skipped[name] = "not enough work due yet"
            continue
        col = active[s["column"]]
        if col.notna().sum() < 3 or col.std() == 0 or pd.isna(col.std()):
            skipped[name] = "every student is the same so far"
            continue
        oriented = col if s["worse"] == "high" else -col
        pcts[name] = oriented.rank(pct=True, method="average").fillna(0.5)
        used[name] = s["weight"]

    P = pd.DataFrame(pcts, index=active.index)
    out = F.copy()
    for name in pcts:
        out[f"pct__{name}"] = P[name]
    if not used:
        out["risk_score"], out["risk_pct"], out["n_worst_signals"] = np.nan, np.nan, 0
        out["tier"] = np.where(out["no_activity"], "no_activity", "none")
        out["worst_signals"] = ""
        return out, used, skipped

    wsum = sum(used.values())
    risk = sum(P[n] * w for n, w in used.items()) / wsum
    t = cfg["tiers"]
    worst = pd.DataFrame({n: (P[n] >= t["worst_quartile_pct"]) & worse_than_median(active, cfg["signals"][n])
                          for n in used})
    out["risk_score"] = risk
    out["risk_pct"] = risk.rank(pct=True, method="max")
    out["n_worst_signals"] = worst.sum(axis=1).reindex(out.index).fillna(0).astype(int)
    tier = pd.Series("none", index=out.index)
    tier[(out["risk_pct"] >= t["watch_risk_pct"]) | (out["n_worst_signals"] >= t["watch_min_worst_signals"])] = "watch"
    tier[out["risk_pct"] >= t["priority_risk_pct"]] = "priority"
    tier[out["n_worst_signals"] == 0] = "none"  # never list someone with no clearly-worse signal (ties in sparse courses)
    tier[out["no_activity"]] = "no_activity"
    out["tier"] = tier
    out["worst_signals"] = worst.apply(lambda r: ";".join(r.index[r]), axis=1).reindex(out.index).fillna("")
    return out, {n: round(w / wsum, 3) for n, w in used.items()}, skipped


def worse_than_median(active, s):
    col, med = active[s["column"]], active[s["column"]].median()
    return (col > med) if s["worse"] == "high" else (col < med)


# ----------------------------------------------------------------------------- grade bounds
def add_grade_bounds(out, course_dir, cutoff, cfg):
    """Joins current / best / lowest grade and applies the grade rule to the lists.
    The ranking is peer-relative; this is absolute, and it acts while the required grade is still in reach:
      falling_short  must average clearly more than they have so far    -> at least Keep an eye on
      needs_high     must average a high score they haven't been earning -> Reach out
      out_of_reach   can no longer earn the required grade               -> Discuss options (its own list)
    out_of_reach is a fact, not a judgment: it applies to every student, active or not, and the agent can't undo it."""
    syl, item_map = gb.load_syllabus(course_dir)
    if syl is None:
        return out, None, None
    items = read_csv(os.path.join(course_dir, "student_items_long.csv"))
    grades, info = gb.compute(items, syl, item_map, cutoff, list(out.index))
    out = out.join(grades[[c for c in ("grade_current", "grade_best", "grade_lowest", "grade_needed_for_pass") if c in grades]])
    out["grade_flag"] = grade_flags(grades, cfg.get("grade_rule", {}))
    active = out["tier"] != "no_activity"
    out.loc[active & (out["grade_flag"] == "falling_short") & (out["tier"] == "none"), "tier"] = "watch"
    out.loc[active & (out["grade_flag"] == "needs_high"), "tier"] = "priority"
    out.loc[out["grade_flag"] == "out_of_reach", "tier"] = "options"
    return out, grades, info


def apply_decisions(out, decisions):
    """Replaces the rules' Reach out / Keep an eye on lists with the agent's. Discuss options and
    no-activity stay as calculated. The rules' own list is kept in rules_tier."""
    listed = {d["id"]: d for d in decisions if d["list"] in ("priority", "watch")}
    order = {d["id"]: i for i, d in enumerate(decisions)}
    ids = pd.Series([short(s) for s in out.index], index=out.index)
    judged = ~out["tier"].isin(["options", "no_activity"])
    out = out.copy()
    out.loc[judged, "tier"] = ids[judged].map(lambda i: listed[i]["list"] if i in listed else "none")
    out["agent_reason"] = ids.map(lambda i: listed[i]["reason"] if i in listed else "").where(judged, "")
    out["agent_order"] = ids.map(order)
    return out


def grade_flags(grades, rule):
    flag = pd.Series("", index=grades.index)
    if "grade_needed_for_pass" not in grades:
        return flag
    need = pd.to_numeric(grades["grade_needed_for_pass"], errors="coerce") * 100
    now = grades["grade_current"]
    ok = grades["grade_graded_n"] >= rule.get("min_graded_items", 3)  # one early quiz isn't a pattern
    flag[ok & (need >= now + rule.get("watch_gap_points", 10))] = "falling_short"
    flag[ok & (need >= rule.get("reach_out_needed_pct", 80)) & (need > now)] = "needs_high"
    flag[need.isna() & grades["grade_best"].notna()] = "out_of_reach"
    return flag


def grade_summary(info, act):
    if info is None:
        return {"computed": False}
    flag = act.get("grade_flag", pd.Series(dtype=str))
    return {"computed": True, "pass_letter": info["pass_letter"], "pass_min_pct": info["pass_min"],
            "students_pass_out_of_reach": int((flag == "out_of_reach").sum()),
            "students_need_high_average": int((flag == "needs_high").sum()),
            "students_falling_short": int((flag == "falling_short").sum()),
            "median_best_possible_pct": round(float(act["grade_best"].median()), 1) if "grade_best" in act else None,
            "unmapped_items": info["unmapped_items"]}


def grade_caveats(info):
    if info is None:
        return ["No confirmed syllabus yet, so grade ranges aren't included."]
    c = []
    if info["unmapped_items"]:
        c.append(f"{len(info['unmapped_items'])} graded item(s) aren't matched to a syllabus category and are left out of the grade ranges.")
    if (info.get("late_policy") or {}).get("accepted") != "yes":
        c.append("Work past its deadline with nothing turned in counts as zero in the best possible grade.")
    return c


# ----------------------------------------------------------------------------- trends (memory)
def add_trends(out, history, week_end, cfg):
    tcfg = cfg["trends"]
    prior = history[history["week_end"] < week_end] if len(history) else history
    out = out.copy()
    for col in ("prev_tier", "status"):
        out[col] = ""
    out["prev_risk_pct"] = np.nan
    out["risk_delta"] = np.nan
    out["weeks_listed_streak"] = 0
    out["own_baseline_content_week"] = np.nan
    out["engagement_drop"] = False
    if len(prior) == 0:
        out["status"] = np.where(out["tier"].isin(LISTED), "new", "")
        return out, None
    last_week = prior["week_end"].max()
    lw = prior[prior["week_end"] == last_week].set_index("student_id_hash")
    out["prev_tier"] = lw["tier"].reindex(out.index).fillna("")
    out["prev_risk_pct"] = lw["risk_pct"].reindex(out.index)
    out["risk_delta"] = out["risk_pct"] - out["prev_risk_pct"]

    weeks = sorted(prior["week_end"].unique(), reverse=True)
    piv = prior.pivot_table(index="student_id_hash", columns="week_end", values="tier", aggfunc="first")
    cw = prior.pivot_table(index="student_id_hash", columns="week_end", values="content_opened_this_week", aggfunc="first")
    for sid in out.index:
        streak = 1 if out.at[sid, "tier"] in LISTED else 0
        if streak and sid in piv.index:
            for wk in weeks:
                if piv.at[sid, wk] in LISTED:
                    streak += 1
                else:
                    break
        out.at[sid, "weeks_listed_streak"] = streak
        if sid in cw.index:
            recent = cw.loc[sid, weeks[: tcfg["baseline_weeks"]]].dropna()
            if len(recent) >= tcfg["engagement_min_prior_weeks"]:
                out.at[sid, "own_baseline_content_week"] = float(recent.mean())

    # Engagement drop is judged against the student's own recent weeks AND against how much the
    # whole class dropped, so a quiet week for everyone (exam week, spring break) flags nobody.
    base = out["own_baseline_content_week"]
    ok = (base >= tcfg["engagement_min_baseline"]) & ~out["no_activity"]
    ratio = out["content_opened_this_week"] / base
    class_ratio = float(ratio[ok].median()) if ok.any() else 0.0
    out["class_engagement_ratio"] = class_ratio
    out["engagement_drop"] = ok & (class_ratio > 0) & (ratio <= tcfg["engagement_drop_ratio"] * class_ratio)

    def status(r):
        now, before = r["tier"], r["prev_tier"]
        if now == "options" and before != "options":
            return "out_of_reach"
        if now in LISTED and before not in LISTED:
            return "new"
        if now == "priority" and before == "watch":
            return "escalated"
        if now == "watch" and before == "priority":
            return "improved"
        if now in LISTED:
            return "continuing"
        if before in LISTED and now == "none":
            return "cleared"
        if now == "none" and (r["engagement_drop"] or (pd.notna(r["risk_delta"]) and r["risk_delta"] >= tcfg["rising_delta_pct"])):
            return "slipping"
        return ""

    out["status"] = out.apply(status, axis=1)
    return out, last_week


# ----------------------------------------------------------------------------- explanation text
def days_phrase(v):
    """Days before a deadline (negative = after) as plain words: '2 days early', '5 days late'."""
    a = abs(v)
    if a < 0.5:
        return "right around the deadline"
    n = int(round(a))
    return f"about {n} day{'s' if n != 1 else ''} {'early' if v > 0 else 'late'}"


def describe(sig, r, med):
    """One plain-language sentence fragment, written for an instructor, with the typical student for comparison."""
    if sig == "grade_standing":
        return f"has averaged {r['mean_pct_so_far']:.0f}% on graded work so far, counting work not turned in as zero (typical student: {med['mean_pct_so_far']:.0f}%)"
    if sig == "missing_work":
        return f"hasn't turned in {int(r['missing_n'])} of {int(r['items_due'])} assignments so far (typical student: {med['missing_n']:.0f})"
    if sig == "submission_timing":
        return f"usually turns work in {days_phrase(r['mean_days_before_due'])} (typical student: {days_phrase(med['mean_days_before_due'])})"
    if sig == "discussion":
        return f"missed {int(r['disc_missed_n'])} of {int(r['disc_due'])} graded discussions (typical student: {med['disc_missed_n']:.0f})"
    if sig == "content_opened":
        return f"has opened {int(r['content_opened'])} pieces of course material so far (typical student: {med['content_opened']:.0f})"
    if sig == "active_days":
        return f"has been active in the course on {int(r['active_days'])} days so far (typical student: {med['active_days']:.0f})"
    if sig == "late_rate":
        return f"turned in {int(r['late_n'])} of {int(r['submitted_n'])} assignments late (typical student: {med['late_rate']:.0%} late)"
    return sig


def visibly_worse(sig, r, med):
    """True when the plain-language comparison shows the student behind the typical student.
    Ranking uses finer measures (e.g. per-assignment comparisons), so a student can rank behind
    while the rounded, everyday numbers look level or ahead; those lines would confuse an
    instructor, so they are left out of the explanation (the ranking itself is unchanged)."""
    if sig == "grade_standing":
        return round(r["mean_pct_so_far"]) < round(med["mean_pct_so_far"])
    if sig == "submission_timing":
        return days_phrase(r["mean_days_before_due"]) != days_phrase(med["mean_days_before_due"]) \
            and r["mean_days_before_due"] < med["mean_days_before_due"]
    if sig == "late_rate":
        return f"{r['late_rate']:.0%}" != f"{med['late_rate']:.0%}"
    return True


def student_entry(sid, r, med, cfg, grades=None):
    signals = []
    for sig in [s for s in r["worst_signals"].split(";") if s]:
        if not visibly_worse(sig, r, med):
            continue
        signals.append({"signal": sig, "label": cfg["signals"][sig]["label"],
                        "class_percentile_worse_than": round(float(r[f"pct__{sig}"]), 2),
                        "text": describe(sig, r, med)})
    e = {
        "id": short(sid),
        "tier": r["tier"],
        "status": r["status"],
        "agent_reason": r["agent_reason"] or None,
        "rules_tier": r["rules_tier"],
        "risk_pct": round(float(r["risk_pct"]), 2) if pd.notna(r["risk_pct"]) else None,
        "prev_risk_pct": round(float(r["prev_risk_pct"]), 2) if pd.notna(r["prev_risk_pct"]) else None,
        "prev_tier": r["prev_tier"] or None,
        "weeks_listed_streak": int(r["weeks_listed_streak"]),
        "signals_in_worst_quartile": signals,
        "this_week": {
            "assignments_due": int(r["items_due_this_week"]),
            "assignments_missing": int(r["missing_this_week"]),
            "content_opened": int(r["content_opened_this_week"]),
            "active_days": int(r["active_days_this_week"]),
            "days_since_last_open": None if pd.isna(r["days_since_last_open"]) else int(r["days_since_last_open"]),
        },
    }
    if r["engagement_drop"]:
        e["engagement_drop"] = {
            "content_opened_this_week": int(r["content_opened_this_week"]),
            "own_recent_weekly_average": round(float(r["own_baseline_content_week"]), 1),
            "class_typical_ratio_vs_own_average": round(float(r["class_engagement_ratio"]), 2),
        }
    if grades is not None and sid in grades.index:
        g = grades.loc[sid]
        pct = lambda v: None if v is None or pd.isna(v) else round(float(v), 1)
        e["grade"] = {
            "current_pct": pct(g["grade_current"]),
            "best_possible_pct": pct(g["grade_best"]),
            "lowest_possible_pct": pct(g["grade_lowest"]),
            "needed_for_pass_pct": None if pd.isna(g.get("grade_needed_for_pass", np.nan)) else round(float(g["grade_needed_for_pass"]) * 100),
            "pass_out_of_reach": r.get("grade_flag", "") == "out_of_reach",
            "flag": r.get("grade_flag", ""),
            "missing_past_due": int(g["grade_missing_n"]),
            "by_category": json.loads(g["grade_categories"]),
            "text": gb.describe(g),
        }
    if r["status"] == "slipping" and pd.notna(r["risk_delta"]):
        e["risk_change_since_last_week"] = round(float(r["risk_delta"]), 2)
    return e


# ----------------------------------------------------------------------------- main entry
def run_week(course_dir, week_end, out_dir, cfg=None, replay=False, cutoff=None, week=None, backfill=False,
             decisions=None):
    """week_end: last day of the reporting week (a date). cutoff: exact moment the data reflects
    (e.g. the export time); defaults to week_end + week['cutoff_time']. week: week_settings()."""
    cfg = cfg or load_config()
    week = week or week_settings(cfg)
    course_id = os.path.basename(os.path.normpath(course_dir))
    ids, g, ct, meta = prepare(course_dir, cfg)
    term_start, term_end = term_bounds(g, ct, week["ends_on"])
    week_end = pd.Timestamp(week_end).normalize()
    cutoff = pd.Timestamp(cutoff) if cutoff is not None else week_end + pd.Timedelta(week["cutoff_time"])
    if cutoff < week_end:
        raise ValueError(f"cutoff {cutoff} is before the week end {week_end.date()}")
    week_key = week_end.strftime("%Y-%m-%d")

    F, coverage, issues = compute_features(ids, g, ct, cutoff, week["grace_hours"])
    out, weights, skipped = score(F, coverage, meta, cfg)
    out, grades, grade_info = add_grade_bounds(out, course_dir, cutoff, cfg)
    out["rules_tier"] = out["tier"]
    out["agent_reason"], out["agent_order"] = "", np.nan
    if decisions is not None:
        out = apply_decisions(out, decisions)

    os.makedirs(out_dir, exist_ok=True)
    hist_path = os.path.join(out_dir, "history.csv")
    history = pd.read_csv(hist_path) if os.path.exists(hist_path) else pd.DataFrame()
    if len(history):
        history["week_end"] = history["week_end"].astype(str)
    out, last_week = add_trends(out, history, week_key, cfg)

    week_no = int((week_end - term_start).days // 7) + 1
    out.insert(0, "week_end", week_key)
    out.insert(1, "week_number", week_no)
    out = out.reset_index()

    # memory: replace this week's rows, keep everything else
    keep_hist = history[history["week_end"] != week_key] if len(history) else history
    pd.concat([keep_hist, out], ignore_index=True).sort_values(["week_end", "student_id_hash"]).to_csv(hist_path, index=False)

    wdir = os.path.join(out_dir, week_key)
    os.makedirs(wdir, exist_ok=True)
    out.assign(id=out["student_id_hash"].map(short)).to_csv(os.path.join(wdir, "students.csv"), index=False)

    act = out[~out["no_activity"]].set_index("student_id_hash")
    med = act.median(numeric_only=True)
    prev_med = None
    if last_week is not None:
        pw = history[(history["week_end"] == last_week) & (~history["no_activity"].astype(bool))]
        prev_med = {"content_opened_this_week": float(pw["content_opened_this_week"].median()),
                    "active_days_this_week": float(pw["active_days_this_week"].median()),
                    "missing_this_week": float(pw["missing_this_week"].median())}

    everyone = out.set_index("student_id_hash")

    def entries(tier):
        sub = everyone[everyone["tier"] == tier].sort_values(["agent_order", "risk_score"], ascending=[True, False])
        return [student_entry(sid, r, med, cfg, grades) for sid, r in sub.iterrows()]

    caveats = []
    n_active = int((~out["no_activity"]).sum())
    if n_active < cfg["small_class_warning"]:
        caveats.append(f"This class has only {n_active} active students, so one student's change can shift where everyone else stands. Treat the lists as a rough guide.")
    if meta["due_dates_bulk_set"]:
        caveats.append("Most deadlines in this course are set to the same date, so information about missed work only appears once that date has passed.")
    if not meta["has_submission_times"]:
        caveats.append("This course doesn't record when work was turned in, so lateness can't be checked, and 'not turned in' means no score above zero yet.")
    # Only mention skipped areas the course actually has (no point noting discussions in a course without any).
    worth_noting = {k: v for k, v in skipped.items()
                    if not (cfg["signals"][k]["needs"] == "discussions" and meta["discussion_items_total"] == 0)}
    if worth_noting:
        caveats.append("Not used this week: " + "; ".join(f"{cfg['signals'][k]['label']} ({v})" for k, v in worth_noting.items()) + ".")
    if out["no_activity"].mean() > 0.3:
        caveats.append(f"{int(out['no_activity'].sum())} of {len(out)} students haven't done anything in the course yet. Early in the term this usually means they haven't started, not that they're struggling.")
    if coverage["graded_items_due_so_far"] < 3:
        caveats.append("Very little graded work is due yet, so the lists are based mostly on how often students open course material.")
    if DAYS[week_end.weekday()] != week["ends_on"]:
        caveats.append(f"This report's week ends on a {DAYS[week_end.weekday()]}, but the course is set up for weeks ending on {week['ends_on']}, so comparisons with last week may be off.")
    share, nxt_day = deadline_alignment(g, week_end, cutoff)
    if share >= 0.3:
        caveats.append(f"Most deadlines in this course fall on {nxt_day}, the day after this report's week ends, so that work shows up a week late in these reports. Ending the reporting week on {nxt_day} would fix this.")
    if week["grace_hours"] > 0:
        n = coverage["assignments_within_grace_not_yet_counted"]
        caveats.append(f"Work only counts as not turned in once it is {week['grace_hours']:g} hours past due"
                       + (f"; {n} assignment(s) that came due in the last {week['grace_hours']:g} hours will appear in next week's report." if n else "."))
    caveats += grade_caveats(grade_info)
    if backfill:
        caveats.append("Rebuilt from a later export, so some work graded after this week ended already shows a grade.")
    if replay:
        caveats.append("Practice run on a past course: grades come from the end-of-term records, so some work already shows a grade that hadn't been entered yet at the time.")
        if coverage["submissions_after_cutoff_not_counted"]:
            caveats.append(f"{coverage['submissions_after_cutoff_not_counted']} assignments were turned in after this week ended; they count as not turned in for this week, as they were at the time.")

    snap = {
        "course_id": course_id,
        "week_number": week_no,
        "week_start": (week_end - pd.Timedelta(days=6)).strftime("%Y-%m-%d"),
        "week_end": week_key,
        "previous_report_week": last_week,
        "week_definition": {
            "ends_on": week["ends_on"],
            "data_cutoff": cutoff.isoformat(),
            "grace_hours": week["grace_hours"],
            "assignments_counted_if_due_by": (cutoff - pd.Timedelta(hours=week["grace_hours"])).isoformat(),
            "this_week_assignment_window_starts": (cutoff - pd.Timedelta(hours=week["grace_hours"]) - pd.Timedelta(days=7)).isoformat(),
        },
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "replay_mode": replay,
        "backfilled": backfill,
        "decided_by": "rules" if decisions is None else "agent",
        "rules_only": [short(s) for s, r in everyone.iterrows() if r["rules_tier"] in ("priority", "watch") and r["tier"] == "none"],
        "data_coverage": {**meta, **coverage, "active_students": n_active,
                          "no_activity_students": int(out["no_activity"].sum())},
        "signals_used_with_weights": weights,
        "grade_summary": grade_summary(grade_info, everyone),
        "signals_skipped": skipped,
        "class_summary": {
            "median_mean_pct_so_far": round(float(med.get("mean_pct_so_far", np.nan)), 1),
            "median_missing_so_far": float(med.get("missing_n", np.nan)),
            "median_content_opened_so_far": float(med.get("content_opened", np.nan)),
            "this_week": {
                "median_content_opened": float(med.get("content_opened_this_week", np.nan)),
                "median_active_days": float(med.get("active_days_this_week", np.nan)),
                "students_with_zero_activity": int((act["active_days_this_week"] == 0).sum()),
                "students_missing_work_due_this_week": int((act["missing_this_week"] > 0).sum()),
            },
            "last_week": prev_med,
            "assignments_due_this_week": sorted(issues, key=lambda x: -x["missing_share"]),
            "class_wide_issues": [i for i in issues if i["missing_share"] >= cfg["class_issue_missing_share"]],
        },
        "priority": entries("priority"),
        "watch": entries("watch"),
        "options": entries("options"),
        "slipping": [student_entry(sid, r, med, cfg, grades) for sid, r in act[act["status"] == "slipping"].sort_values("risk_score", ascending=False).iterrows()],
        "cleared": [{"id": short(s), "prev_tier": r["prev_tier"], "risk_pct": round(float(r["risk_pct"]), 2),
                     "prev_risk_pct": round(float(r["prev_risk_pct"]), 2) if pd.notna(r["prev_risk_pct"]) else None}
                    for s, r in act[act["status"] == "cleared"].iterrows()],
        "no_activity": [short(s) for s in out.loc[out["tier"] == "no_activity", "student_id_hash"]],
        "caveats": caveats,
    }
    snap = to_json_safe(snap)
    with open(os.path.join(wdir, "snapshot.json"), "w", encoding="utf-8") as f:
        json.dump(snap, f, indent=2)
    return snap, wdir


def to_json_safe(o):
    """numpy scalars -> Python, NaN -> null, recursively."""
    if isinstance(o, dict):
        return {str(k): to_json_safe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [to_json_safe(v) for v in o]
    if isinstance(o, (np.bool_, bool)):
        return bool(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (float, np.floating)):
        return None if np.isnan(o) else float(o)
    if o is None or isinstance(o, (int, str)):
        return o
    return str(o)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--course-dir", required=True)
    ap.add_argument("--week-end", required=True, help="last day of the reporting week, YYYY-MM-DD")
    ap.add_argument("--out-dir", required=True, help="per-course report folder, e.g. reports/<course_id>")
    ap.add_argument("--cutoff", help="exact moment the data reflects, e.g. the export time '2026-03-09T09:00'; "
                                     "default: week end + cutoff time from config (23:59:59)")
    ap.add_argument("--week-ends-on", help="weekday the course's weeks end on (default from config: Sunday)")
    ap.add_argument("--cutoff-time", help="time of day the week closes, HH:MM[:SS] (ignored when --cutoff is given)")
    ap.add_argument("--grace-hours", type=float, help="hours after a deadline before work counts as missing (default 0)")
    ap.add_argument("--config", default=CONFIG_PATH)
    ap.add_argument("--replay", action="store_true", help="mark the snapshot as built from an end-of-term export")
    a = ap.parse_args()
    cfg = load_config(a.config)
    week = week_settings(cfg, a.week_ends_on, a.cutoff_time, a.grace_hours)
    snap, wdir = run_week(a.course_dir, a.week_end, a.out_dir, cfg, a.replay, a.cutoff, week)
    for c in snap["caveats"]:
        if "set up for weeks ending" in c or "the day after this report" in c:
            print("WARNING:", c, file=sys.stderr)
    print(f"{snap['course_id']} week {snap['week_number']} ({snap['week_end']}): "
          f"{len(snap['priority'])} priority, {len(snap['watch'])} watch, {len(snap['slipping'])} slipping, "
          f"{len(snap['cleared'])} cleared, {len(snap['no_activity'])} no activity -> {wdir}")


if __name__ == "__main__":
    sys.exit(main())
