#!/usr/bin/env python3
"""Decide whether a scheduled run should fetch data now (prints run=true|false for GitHub Actions).

Run when:
  * a fixture kicked off between 1h45m and 12h ago and has no result yet (results are due), or
  * it is the daily catch-up slot (06:00-06:59 UTC), which picks up corrections, postponements
    and football-data.co.uk replacing faster-source scores.
Manual runs (workflow_dispatch) always run; the workflow skips this check for them.
"""
import json, os, sys
from datetime import datetime, timezone, timedelta

now = datetime.now(timezone.utc)
reason = None
path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "fixtures.json")
try:
    fixtures = json.load(open(path)).get("fixtures", [])
except Exception as e:  # no calendar yet: always run
    fixtures, reason = [], f"no calendar ({e})"

due = []
for f in fixtures:
    try:
        ko = datetime.fromisoformat(f["utc"].replace("Z", "+00:00"))
    except Exception:
        continue
    if timedelta(minutes=105) <= now - ko <= timedelta(hours=12):
        due.append(f"{f['h']} v {f['a']} (kick-off {ko:%a %H:%M} UTC)")

if due:
    reason = f"{len(due)} result(s) due: " + "; ".join(due[:5])
elif now.hour == 6:
    reason = "daily catch-up"

print(f"{now:%Y-%m-%d %H:%M} UTC -> {'run' if reason else 'skip'}" + (f": {reason}" if reason else ": no results due"), file=sys.stderr)
out = os.environ.get("GITHUB_OUTPUT")
line = f"run={'true' if reason else 'false'}\n"
if out:
    open(out, "a").write(line)
else:
    print(line, end="")
