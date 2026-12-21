"""Publish one image post to the Aqari Facebook Page and Instagram account.

python3 post.py <image.jpg> <caption.txt> [--fb-only|--ig-only]
or, from Python: publish(image_path, caption, facebook=True, instagram=True)

The system user token is added to requests by the session's network proxy, so
it never appears here. The Page's own token is fetched at run time, kept in
memory, and never printed.
"""
import json, subprocess, sys, time, urllib.parse

API = "https://graph.facebook.com/v21.0"
PAGE_ID = "1321213854406382"   # Aqari
IG_ID = "17841432061835742"    # @aqari_ly


def curl(args):
    out = subprocess.run(["curl", "-sS", "-m", "120"] + args, capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"curl failed: {out.stderr.strip()}")
    data = json.loads(out.stdout)
    if isinstance(data, dict) and "error" in data:
        err = data["error"]
        raise SystemExit(f"Meta error {err.get('code')}: {err.get('message')}")
    return data


def page_token():
    data = curl([f"{API}/me/accounts?fields=id,access_token"])
    for acc in data.get("data", []):
        if acc["id"] == PAGE_ID:
            return acc["access_token"]
    raise SystemExit("The Aqari Page is not available to this token.")


def publish(image, caption, facebook=True, instagram=True):
    """Returns {"facebook_post": id, "instagram_post": permalink} for the parts done."""
    tok = page_token()
    q = urllib.parse.quote(tok)
    result = {}

    if facebook:
        fb = curl(["-X", "POST", f"{API}/{PAGE_ID}/photos?access_token={q}",
                   "-F", f"source=@{image}", "--form-string", f"message={caption}",
                   "--form-string", "published=true"])
        result["facebook_post"] = fb.get("post_id") or fb.get("id")

    if instagram:
        # Instagram fetches the image from a public URL. Upload it to the Page
        # unpublished and hand Instagram that photo's CDN address.
        up = curl(["-X", "POST", f"{API}/{PAGE_ID}/photos?access_token={q}",
                   "-F", f"source=@{image}", "--form-string", "published=false"])
        img = curl([f"{API}/{up['id']}?fields=images&access_token={q}"])
        url = max(img["images"], key=lambda i: i["width"])["source"]
        cont = curl(["-X", "POST", f"{API}/{IG_ID}/media?access_token={q}",
                     "--form-string", f"image_url={url}", "--form-string", f"caption={caption}"])
        for _ in range(30):
            st = curl([f"{API}/{cont['id']}?fields=status_code&access_token={q}"])
            if st.get("status_code") == "FINISHED":
                break
            if st.get("status_code") == "ERROR":
                raise SystemExit("Instagram could not process the image.")
            time.sleep(4)
        pub = curl(["-X", "POST", f"{API}/{IG_ID}/media_publish?access_token={q}",
                    "--form-string", f"creation_id={cont['id']}"])
        link = curl([f"{API}/{pub['id']}?fields=permalink&access_token={q}"])
        result["instagram_post"] = link.get("permalink") or pub["id"]
    return result


if __name__ == "__main__":
    image, caption_file = sys.argv[1], sys.argv[2]
    mode = sys.argv[3] if len(sys.argv) > 3 else ""
    caption = open(caption_file, encoding="utf-8").read().strip()
    print(json.dumps(publish(image, caption, mode != "--ig-only", mode != "--fb-only"), ensure_ascii=False))
