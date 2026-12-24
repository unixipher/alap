# alap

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
