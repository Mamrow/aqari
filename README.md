# Aqari social posts

This branch (`social`) is separate from the app. It holds the posts that go out to the
Aqari Facebook Page and Instagram (@aqari_ly), and the scripts that publish them.

- `content.py`: the queue, in order. Each post has its design text and its caption.
- `generate.py`: draws `posts/<id>.jpg` from `content.py` (`python3 generate.py [ids]`).
- `post.py`: publishes one image and caption to Facebook and Instagram through the Meta Graph API.
- `post_next.py`: publishes the first post that is not on the Page and Instagram yet. It reads what has
  gone out from Meta itself (by each caption's first line), so it saves nothing and never writes to GitHub.

A scheduled Claude task runs `post_next.py` every other day at about 8pm Libya time.
It only posts once per day, and if one network fails the next run finishes that post
on that network alone. Don't edit a caption's first line after it has been posted,
or that post will be treated as new and go out again.

To add posts, append to `POSTS` in `content.py` with the next id, run `generate.py <id>`,
check the image, and commit. Never renumber a post that has already gone out.

Credentials: none are stored here. The Meta system-user token is a network secret on the
Claude environment and is added to requests to graph.facebook.com by its proxy. The
Page token is fetched at run time and never printed or saved.

Posted by hand before the queue started: the partner-offices post (21 Dec 2026).
