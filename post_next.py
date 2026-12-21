"""Publish the next post in the queue to Facebook and Instagram.

    python3 post_next.py            # the scheduled run
    python3 post_next.py --dry-run  # show what would go out, post nothing
    python3 post_next.py --force    # post even if a queue post went out today

What has already gone out is read from the Page and the Instagram account
themselves (a post counts as published when its caption's first line is
there), so nothing needs saving between runs and no write access to GitHub
is needed. A post that reached only one network is finished on the next run,
never re-posted to the network it already reached.
"""
import datetime, json, os, sys

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
from content import POSTS  # noqa: E402
from post import API, IG_ID, PAGE_ID, curl, page_token, publish  # noqa: E402
import urllib.parse  # noqa: E402

TRIPOLI = datetime.timezone(datetime.timedelta(hours=2))


def key(caption):
    return (caption or "").strip().splitlines()[0].strip() if (caption or "").strip() else ""


def published():
    """{first caption line: date posted} for recent Facebook and Instagram posts."""
    q = urllib.parse.quote(page_token())
    fb = curl([f"{API}/{PAGE_ID}/posts?fields=message,created_time&limit=100&access_token={q}"])
    ig = curl([f"{API}/{IG_ID}/media?fields=caption,timestamp&limit=100&access_token={q}"])

    def day(ts):
        return datetime.datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S").replace(
            tzinfo=datetime.timezone.utc).astimezone(TRIPOLI).date().isoformat()

    return ({key(p.get("message")): day(p["created_time"]) for p in fb.get("data", [])},
            {key(p.get("caption")): day(p["timestamp"]) for p in ig.get("data", [])})


def main():
    today = datetime.datetime.now(TRIPOLI).date().isoformat()
    fb, ig = published()
    queue_keys = {key(p["caption"]) for p in POSTS}

    pending = [p for p in POSTS if key(p["caption"]) not in fb or key(p["caption"]) not in ig]
    if not pending:
        print("QUEUE EMPTY: every post in content.py has been published. Add more posts.")
        return
    post = pending[0]
    k = key(post["caption"])
    need_fb, need_ig = k not in fb, k not in ig
    started = not (need_fb and need_ig)

    went_today = [x for x, d in {**fb, **ig}.items() if d == today and x in queue_keys]
    if not started and went_today and "--force" not in sys.argv:
        print(f"SKIPPED: a queue post already went out today ({today}).")
        return

    image = os.path.join(ROOT, "posts", f"{post['id']}.jpg")
    if not os.path.exists(image):
        raise SystemExit(f"Missing image {image}")
    print(f"Next: post {post['id']} ({post['type']}), facebook={need_fb} instagram={need_ig}")
    print(post["caption"])
    if "--dry-run" in sys.argv:
        return

    result = {"id": post["id"], "date": today}
    # Separately, so a failure on one network never undoes the other.
    if need_fb:
        result.update(publish(image, post["caption"], facebook=True, instagram=False))
    if need_ig:
        result.update(publish(image, post["caption"], facebook=False, instagram=True))
    print("PUBLISHED " + json.dumps(result, ensure_ascii=False))


main()
