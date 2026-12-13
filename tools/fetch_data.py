#!/usr/bin/env python3
"""Fetch Premier League data and write the files the model needs.

  data/history.json   every season 1993/94 -> current (match results; xG where the source has it)
  data/fixtures.json  current-season calendar: remaining fixtures + matchweek of every fixture

Sources
  football-data.co.uk  https://www.football-data.co.uk/mmz4281/{9394..}/E0.csv   (results, xG)
  fixturedownload.com  https://fixturedownload.com/feed/json/epl-{year}          (calendar, fast results)

Completed seasons are cached in data/history.json and are not downloaded again.
Results that fixturedownload already has but football-data has not published yet are added
(flagged "src": "fd2"), so the forecast updates as soon as a matchweek ends.

Usage:  python3 tools/fetch_data.py          (standard library only)
"""
import csv, io, json, os, sys, time, urllib.request
from datetime import date, datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "data")
HIST = os.path.join(DATA, "history.json")
FIX = os.path.join(DATA, "fixtures.json")
FD = "https://www.football-data.co.uk/mmz4281/{code}/E0.csv"
FX = "https://fixturedownload.com/feed/json/epl-{year}"
ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates={ymd}"
# ESPN club names (display or short) -> football-data names
ESPN_NAME = {"Nottm Forest": "Nott'm Forest", "Nottingham Forest": "Nott'm Forest", "C Palace": "Crystal Palace", "Man Utd": "Man United",
             "Manchester United": "Man United", "Manchester City": "Man City", "Spurs": "Tottenham", "Tottenham Hotspur": "Tottenham",
             "AFC Bournemouth": "Bournemouth", "Brighton & Hove Albion": "Brighton", "Newcastle United": "Newcastle", "Leeds United": "Leeds",
             "Ipswich Town": "Ipswich", "Hull City": "Hull", "Coventry City": "Coventry", "West Ham United": "West Ham",
             "Wolverhampton Wanderers": "Wolves", "Leicester City": "Leicester", "Sheffield United": "Sheffield United",
             "Luton Town": "Luton", "Norwich City": "Norwich", "Stoke City": "Stoke", "Cardiff City": "Cardiff", "Swansea City": "Swansea"}
UA = {"User-Agent": "epl-title-model/1.0 (+https://github.com)"}
# fixturedownload club names -> football-data names
NAME = {"Man Utd": "Man United", "Spurs": "Tottenham", "Nottingham Forest": "Nott'm Forest", "Newcastle United": "Newcastle",
        "Wolverhampton": "Wolves", "Brighton & Hove Albion": "Brighton", "Sheffield Utd": "Sheffield United", "Leeds United": "Leeds"}


def get(url, tries=4):
    for i in range(tries):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40).read()
        except Exception as e:  # network hiccup: back off and retry
            if i == tries - 1:
                raise
            print(f"  retry {url}: {e}", file=sys.stderr)
            time.sleep(5 * (i + 1))


def epoch_day(y, m, d):
    return (date(y, m, d) - date(1970, 1, 1)).days


def parse_fd_date(s):
    d, m, y = s.split("/")
    y = int(y)
    if y < 100:
        y += 1900 if y > 50 else 2000
    return epoch_day(y, int(m), int(d))


def fnum(row, key):
    v = (row.get(key) or "").strip()
    try:
        return float(v) if v else None
    except ValueError:
        return None


def fetch_fd_season(y):
    code = f"{y % 100:02d}{(y + 1) % 100:02d}"
    raw = get(FD.format(code=code)).decode("latin-1")
    out = []
    for row in csv.DictReader(io.StringIO(raw)):
        if not row.get("HomeTeam") or not (row.get("FTHG") or "").strip():
            continue
        m = {"day": parse_fd_date(row["Date"]), "h": row["HomeTeam"].strip(), "a": row["AwayTeam"].strip(),
             "hg": int(float(row["FTHG"])), "ag": int(float(row["FTAG"]))}
        hx, ax = fnum(row, "HxG"), fnum(row, "AxG")
        if hx is not None and ax is not None:
            m["hx"], m["ax"] = hx, ax
        out.append(m)
    out.sort(key=lambda m: (m["day"], m["h"]))
    return out


def label(y):
    return f"{y}/{(y + 1) % 100:02d}"


def main():
    today = date.today()
    cur_year = today.year if today.month >= 7 else today.year - 1
    cache = {}
    if os.path.exists(HIST):
        for s in json.load(open(HIST))["seasons"]:
            cache[s["season"]] = s
    seasons = []
    for y in range(1993, cur_year + 1):
        lab = label(y)
        n_cached = len(cache.get(lab, {}).get("matches", []))
        complete = n_cached in (380, 462)
        if complete and y < cur_year:
            seasons.append(cache[lab])
            continue
        try:
            ms = fetch_fd_season(y)
            print(f"{lab}: {len(ms)} matches (football-data)")
        except Exception as e:
            if lab in cache:
                print(f"{lab}: download failed ({e}); keeping cached copy", file=sys.stderr)
                ms = cache[lab]["matches"]
            elif y == cur_year:
                print(f"{lab}: no file yet ({e})", file=sys.stderr)
                ms = []
            else:
                raise
        seasons.append({"season": lab, "matches": ms})

    # ---- current-season calendar + any results football-data has not published yet ----
    cur = seasons[-1]
    fx_doc = None
    try:
        fx = json.loads(get(FX.format(year=cur_year)))
        have = {(m["h"], m["a"]): m for m in cur["matches"]}
        rounds, remaining, added, mismatches = {}, [], 0, []
        for r in fx:
            h, a = NAME.get(r["HomeTeam"], r["HomeTeam"]), NAME.get(r["AwayTeam"], r["AwayTeam"])
            utc = r["DateUtc"].replace(" ", "T")
            rounds[f"{h}|{a}"] = r["RoundNumber"]
            hs, as_ = r.get("HomeTeamScore"), r.get("AwayTeamScore")
            if hs is None or as_ is None:
                if (h, a) not in have:
                    remaining.append({"round": r["RoundNumber"], "utc": utc, "h": h, "a": a})
                continue
            if (h, a) in have:
                m = have[(h, a)]
                if (m["hg"], m["ag"]) != (hs, as_):
                    mismatches.append(f"{h} v {a}: football-data {m['hg']}-{m['ag']} vs fixturedownload {hs}-{as_}")
            else:
                d = datetime.fromisoformat(utc.replace("Z", "+00:00")).astimezone(timezone.utc)
                cur["matches"].append({"day": epoch_day(d.year, d.month, d.day), "h": h, "a": a, "hg": int(hs), "ag": int(as_), "src": "fd2"})
                added += 1
        cur["matches"].sort(key=lambda m: (m["day"], m["h"]))
        teams = {m["h"] for m in cur["matches"]} | {m["a"] for m in cur["matches"]}
        unknown = sorted({t for k in rounds for t in k.split("|")} - teams) if cur["matches"] else []
        if unknown:
            print("WARNING club names not matched between sources:", unknown, file=sys.stderr)
        for x in mismatches:
            print("WARNING score mismatch:", x, file=sys.stderr)
        fx_doc = {"retrieved": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "source": FX.format(year=cur_year),
                  "season": cur["season"], "fixtures": sorted(remaining, key=lambda f: (f["utc"], f["h"])), "rounds": rounds,
                  "added_from_fixturedownload": added, "score_mismatches": mismatches, "unmatched_names": unknown}
        print(f"calendar: {len(remaining)} fixtures remaining; {added} result(s) added from fixturedownload")
    except Exception as e:
        print("calendar not updated:", e, file=sys.stderr)

    # ---- ESPN scoreboard: fastest source; fills results neither of the others has posted yet ----
    try:
        if cur["matches"]:
            teams = {m["h"] for m in cur["matches"]} | {m["a"] for m in cur["matches"]}
            have = {(m["h"], m["a"]): m for m in cur["matches"]}
            last_day = max(m["day"] for m in cur["matches"])
            fd_days = [m["day"] for m in cur["matches"] if m.get("src") is None]
            # re-check everything since football-data's last result (max 14 days back) so faster-source scores get cross-checked
            start = max(last_day - 14, (max(fd_days) if fd_days else last_day) - 1)
            today_day = epoch_day(today.year, today.month, today.day) + 1
            added_e, checked, problems = 0, 0, []
            for dday in range(start, today_day + 1):
                d = date(1970, 1, 1).toordinal() + dday
                ymd = date.fromordinal(d).strftime("%Y%m%d")
                j = json.loads(get(ESPN.format(ymd=ymd), tries=2))
                for e in j.get("events", []):
                    c = e["competitions"][0]
                    if c["status"]["type"].get("name") != "STATUS_FULL_TIME":
                        continue
                    side = {x["homeAway"]: x for x in c["competitors"]}
                    def nm(x):
                        for k in (x["team"].get("shortDisplayName"), x["team"].get("displayName"), x["team"].get("name")):
                            k2 = ESPN_NAME.get(k, k)
                            if k2 in teams:
                                return k2
                        return None
                    h, a = nm(side["home"]), nm(side["away"])
                    if not h or not a:
                        problems.append(f"unmatched ESPN names: {side['home']['team'].get('displayName')} v {side['away']['team'].get('displayName')}")
                        continue
                    hs, as_ = int(side["home"]["score"]), int(side["away"]["score"])
                    if (h, a) in have:
                        checked += 1
                        m = have[(h, a)]
                        if (m["hg"], m["ag"]) != (hs, as_):
                            problems.append(f"{h} v {a}: stored {m['hg']}-{m['ag']} vs ESPN {hs}-{as_}")
                        continue
                    dt = datetime.fromisoformat(e["date"].replace("Z", "+00:00"))
                    cur["matches"].append({"day": epoch_day(dt.year, dt.month, dt.day), "h": h, "a": a, "hg": hs, "ag": as_, "src": "espn"})
                    have[(h, a)] = cur["matches"][-1]
                    added_e += 1
            cur["matches"].sort(key=lambda m: (m["day"], m["h"]))
            for x in problems:
                print("WARNING", x, file=sys.stderr)
            if fx_doc:
                fx_doc["fixtures"] = [f for f in fx_doc["fixtures"] if (f["h"], f["a"]) not in have]
                fx_doc["score_mismatches"] = fx_doc.get("score_mismatches", []) + [p for p in problems if " vs ESPN " in p]
                fx_doc["added_from_espn"] = added_e
            print(f"ESPN: {added_e} result(s) added, {checked} cross-checked, {len(problems)} problem(s)")
    except Exception as e:
        print("ESPN not used:", e, file=sys.stderr)

    os.makedirs(DATA, exist_ok=True)
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")

    def write_if_changed(path, doc):
        """Keep the old 'retrieved' stamp when the content is unchanged, so an idle run changes no files."""
        if os.path.exists(path):
            old = json.load(open(path))
            if {k: v for k, v in old.items() if k != "retrieved"} == {k: v for k, v in doc.items() if k != "retrieved"}:
                print("unchanged:", os.path.basename(path))
                return False
        with open(path, "w") as f:
            json.dump(doc, f, separators=(",", ":"))
        print("updated:", os.path.basename(path))
        return True

    write_if_changed(HIST, {"retrieved": now, "source": "https://www.football-data.co.uk/englandm.php", "seasons": seasons})
    if fx_doc:
        fx_doc["retrieved"] = now
        write_if_changed(FIX, fx_doc)
    print("current season:", cur["season"], len(cur["matches"]), "matches played")


if __name__ == "__main__":
    main()
