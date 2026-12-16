"""Garmin Connect sync for Fintrack (personal use).

GET /api/garmin?dates=YYYY-MM-DD,YYYY-MM-DD[&activitiesFrom=YYYY-MM-DD]   (header: x-sync-key: <SYNC_KEY>)
-> {"days": {"YYYY-MM-DD": {"steps": int|null, "sleep": float|null,
                             "sleepScore": int|null, "restingHR": int|null}},
    "activities": {"YYYY-MM-DD": [{id, name, type, start, durationMin, distanceKm,
                                   avgSpeed, avgHR, maxHR, calories}]},   # only with activitiesFrom
    "activitiesFrom": "YYYY-MM-DD", "activitiesTo": "YYYY-MM-DD"}

Vercel environment variables:
  GARMIN_EMAIL, GARMIN_PASSWORD  Garmin Connect login (two-step verification must be off)
  SYNC_KEY                       any long random string; the app sends it to prove it's you
  GARMINTOKENS (optional)        saved token JSON, used before falling back to the password

Uses the unofficial `garminconnect` library, so Garmin can break it at any time.
"""

import hmac
import json
import os
import re
from datetime import date
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

from garminconnect import (
    Garmin,
    GarminConnectAuthenticationError,
    GarminConnectConnectionError,
    GarminConnectTooManyRequestsError,
)

# Warm serverless instances reuse /tmp and module globals, so we don't log in on every request.
TOKEN_PATH = "/tmp/garmin-tokens"
_client = None

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_DAYS = 7
MAX_ACTIVITY_DAYS = 14


class SyncError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def _seed_tokens():
    """Copy GARMINTOKENS from the environment into /tmp on a cold start."""
    saved = os.environ.get("GARMINTOKENS", "").strip()
    token_file = os.path.join(TOKEN_PATH, "garmin_tokens.json")
    if saved and not os.path.exists(token_file):
        os.makedirs(TOKEN_PATH, mode=0o700, exist_ok=True)
        with open(token_file, "w") as f:
            f.write(saved)
        os.chmod(token_file, 0o600)


def _get_client():
    global _client
    if _client is not None:
        return _client
    email = os.environ.get("GARMIN_EMAIL")
    password = os.environ.get("GARMIN_PASSWORD")
    if not email or not password:
        raise SyncError(500, "GARMIN_EMAIL and GARMIN_PASSWORD aren't set in Vercel.")
    # Always pass the /tmp path (not GARMINTOKENS directly) so refreshed tokens get saved there.
    _seed_tokens()
    client = Garmin(email, password)
    try:
        client.login(TOKEN_PATH)
    except GarminConnectTooManyRequestsError:
        raise SyncError(429, "Garmin is rate-limiting sign-ins. Try again in an hour.")
    except GarminConnectAuthenticationError as e:
        if "mfa" in str(e).lower():
            raise SyncError(401, "Garmin asked for a two-step verification code. Turn it off in Garmin Connect, or set GARMINTOKENS.")
        raise SyncError(401, "Garmin rejected the login. Check GARMIN_EMAIL and GARMIN_PASSWORD in Vercel.")
    except GarminConnectConnectionError:
        raise SyncError(502, "Couldn't reach Garmin Connect. Try again shortly.")
    _client = client
    return client


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _day(client, date):
    out = {"steps": None, "sleep": None, "sleepScore": None, "restingHR": None}

    summary = client.get_user_summary(date) or {}
    out["steps"] = _num(summary.get("totalSteps"))
    out["restingHR"] = _num(summary.get("restingHeartRate"))

    # Garmin files a night's sleep under the date you woke up, which matches Fintrack's "sleep" for that day.
    sleep = (client.get_sleep_data(date) or {}).get("dailySleepDTO") or {}
    secs = _num(sleep.get("sleepTimeSeconds"))
    if secs:
        out["sleep"] = round(secs / 3600, 1)
    score = ((sleep.get("sleepScores") or {}).get("overall") or {}).get("value")
    out["sleepScore"] = _num(score)
    return out


def _activity(a):
    start = a.get("startTimeLocal") or ""
    dist = _num(a.get("distance"))
    dur = _num(a.get("duration")) or _num(a.get("elapsedDuration"))
    rnd = lambda v: round(v) if v is not None else None
    return start[:10], {
        "id": a.get("activityId"),
        "name": a.get("activityName") or "",
        "type": ((a.get("activityType") or {}).get("typeKey")) or "other",
        "start": start[11:16],
        "durationMin": round(dur / 60, 1) if dur else None,
        "distanceKm": round(dist / 1000, 2) if dist else None,
        "avgSpeed": _num(a.get("averageSpeed")),  # metres per second
        "avgHR": rnd(_num(a.get("averageHR"))),
        "maxHR": rnd(_num(a.get("maxHR"))),
        "calories": rnd(_num(a.get("calories"))),
    }


def _activities(client, start, end):
    out = {}
    for a in client.get_activities_by_date(start, end, sortorder="asc") or []:
        day, act = _activity(a)
        if DATE_RE.match(day):
            out.setdefault(day, []).append(act)
    return out


def _fetch(client, dates, activities_from):
    result = {"days": {d: _day(client, d) for d in dates}}
    if activities_from:
        to = max(dates)
        result["activities"] = _activities(client, activities_from, to)
        result["activitiesFrom"] = activities_from
        result["activitiesTo"] = to
    return result


def sync(dates, activities_from=None):
    global _client
    client = _get_client()
    try:
        return _fetch(client, dates, activities_from)
    except GarminConnectAuthenticationError:
        # Session expired on a warm instance: log in again once.
        _client = None
        client = _get_client()
        return _fetch(client, dates, activities_from)
    except GarminConnectTooManyRequestsError:
        raise SyncError(429, "Garmin is rate-limiting requests. Try again later.")
    except GarminConnectConnectionError:
        raise SyncError(502, "Couldn't reach Garmin Connect. Try again shortly.")


def handle(query, headers):
    """Returns (status, body dict). Kept separate from the HTTP class so it can be tested."""
    expected = os.environ.get("SYNC_KEY", "")
    given = headers.get("x-sync-key") or ""
    if not expected:
        return 500, {"error": "SYNC_KEY isn't set in Vercel."}
    if not hmac.compare_digest(given.encode(), expected.encode()):
        return 401, {"error": "Wrong sync key."}

    dates = [d for d in (query.get("dates", [""])[0]).split(",") if d]
    if not dates or len(dates) > MAX_DAYS or not all(DATE_RE.match(d) for d in dates):
        return 400, {"error": f"Pass 1-{MAX_DAYS} dates as ?dates=YYYY-MM-DD,YYYY-MM-DD"}

    activities_from = query.get("activitiesFrom", [""])[0] or None
    if activities_from:
        try:
            span = (date.fromisoformat(max(dates)) - date.fromisoformat(activities_from)).days
        except ValueError:
            span = -1
        if not DATE_RE.match(activities_from) or not 0 <= span < MAX_ACTIVITY_DAYS:
            return 400, {"error": f"activitiesFrom must be a date up to {MAX_ACTIVITY_DAYS - 1} days before the last date"}

    try:
        return 200, sync(dates, activities_from)
    except SyncError as e:
        return e.status, {"error": e.message}
    except Exception as e:  # never leak details that might include credentials
        print("Garmin sync failed:", type(e).__name__)
        return 500, {"error": "Garmin sync failed unexpectedly."}


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        query = parse_qs(urlparse(self.path).query)
        headers = {k.lower(): v for k, v in self.headers.items()}
        status, body = handle(query, headers)
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)
