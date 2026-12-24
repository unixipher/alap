# alap

Simple video calls in the browser. Log in with Google, start a call, and send the link, such as `ourdomain.com/AbX4`.

- `web/` is the website: plain HTML, CSS and JavaScript, with nothing to build.
- `server/` is a small Rust server. It shows the website, checks the login, and passes on the video and sound.
