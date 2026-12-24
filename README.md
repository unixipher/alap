# Alap

Simple video calls in the browser. Log in with Google, start a call, and send the link, such as `ourdomain.com/AbX4`.

- `web/` is the website: plain HTML, CSS and JavaScript, with nothing to build.
- `server/` is a small Rust server. It shows the website, checks the login, and passes on the video and sound.

## Start it

1. Make a file `.env` with `CLERK_PUBLISHABLE_KEY=` and your key from Clerk.
2. Run `./start.sh` and open http://localhost:5173

## Settings

| Name | Meaning |
|---|---|
| `CLERK_PUBLISHABLE_KEY` | From Clerk Dashboard > API keys. `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` works too. The secret key is not needed. |
| `ADDRESS` | Where the server listens. Normally `127.0.0.1:5173`. |
| `MEDIA_PORT` | The UDP port for video and sound. Normally `5180`. On a real server, open it in the firewall. |
| `MEDIA_IP` | The address where browsers find that port. Normally the address of this computer in your network. On a real server, its public address. |
| `WEB` | The folder of the website. Normally `web`. |

On a real domain, put a web server with HTTPS in front, because browsers allow the camera only over HTTPS.
It must pass on WebSockets and keep the `Host` header.

## Good to know

- Up to 8 people can be in a call. The person who started it lets the others in. When they leave, the person who has been there longest does.
- With two people, the other person fills the page in up to 1080p at 60 frames per second. With three, the two others are side by side. From four on, everyone has a tile of the same size. A shared screen is big, with the people in a row below.
- On slow internet the bitrate goes down first, then the size of the picture. Sound goes on when video is not possible any more.
- All video goes through the server, so it needs good internet: for each person up to about 15 Mbit/s in and 25 Mbit/s out.
- Calls are end-to-end encrypted: the browsers lock video and sound for each other, and the server cannot open them. It still knows who is in a call, when, how loud they are, and their reactions. The keys go through the server too, locked. To be sure that it does not cheat, compare the security code in the smiley menu.
- In the chat, you choose who gets each message: everyone, or one person. Messages are end-to-end encrypted too, and the server cannot tell what they say or whether they are private. They are not saved: people who join later do not see older messages, and they are gone when you leave or load the page again.
- Background blur is off until you choose low, medium or high in the smiley menu. It happens on your device, needs about 80 MB more memory while it is on, and frees it when you turn it off. `web/blur/` has what finds you in the picture, made by Google (Apache License 2.0). Browsers that cannot do it do not show it.
- Screen sharing and picture in picture are only for computers, as browsers on phones and tablets do not have them.
- Dark mode follows your device until you choose in your account at the top right, or in the smiley menu during a call.
- Two minutes after everyone has left, a link is free for anyone.
- Recent calls are saved only in the browser.
- One person can try at most 30 links in a minute, so guessing a code takes very long.

## Tests

`cargo test --manifest-path server/Cargo.toml` tests the server.
`tests/call.spec.js` tests real calls between browser pages with Playwright. It needs the server on port 5174,
built with `--features test-login`. Never use that feature on a real server, because it accepts any login.
