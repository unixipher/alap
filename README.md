# Alap

Simple video calls in the browser. Log in with Google, start a call, and send the link, such as `ourdomain.com/abc-defg-hij`.

- `web/` is the website: plain HTML, CSS and JavaScript, with nothing to build.
- `server/` is a small Rust server. It shows the website, checks the login, and passes on the video and sound.

## Start it

1. Make a file `.env` with `CLERK_PUBLISHABLE_KEY=` and your key from Clerk.
2. Run `./start.sh` and open http://localhost:5173

The first time, it also loads the files for live captions with `./get-captions.sh`. They are too big for git, so put `web/captions/english/` on your server too.

## Settings

| Name | Meaning |
|---|---|
| `CLERK_PUBLISHABLE_KEY` | From Clerk Dashboard > API keys. `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` works too. The secret key is not needed. |
| `RECORDING_SECRET` | At least 32 random letters, for the keys of recordings, and to know who made a link. `./start.sh` makes one. Keep a copy: when it changes, nobody can open old recordings any more, and old links stop working. Without it, nobody can record, and links work until the server starts again. |
| `GOOGLE_CLIENT_ID` | For the backup in Google Drive. Without it, there is no button for it. In Google Cloud, turn on the Google Drive API, add the scope `https://www.googleapis.com/auth/drive.appdata` under Data Access, and make an OAuth client of the type "Web application" with the address of your site as a JavaScript origin. The ID is no secret. |
| `GOOGLE_CLIENT_SECRET` | From the same OAuth client. With it, people say yes to Google once, and the backup goes on by itself every day. Without it, Google asks them again after an hour. This one is a secret. |
| `GEMINI_API_KEY` | From Google Cloud, for the Vertex AI API. For translated captions. Without it, there is no button for them. Google takes money for each use, so set a budget there, and let the key work only for this API and from the address of your server. |
| `GEMINI_MODEL` | Another Gemini model. Normally `gemini-3.1-flash-lite`. |
| `NVDIA_API_KEY` | From https://build.nvidia.com, for AI summaries of recorded calls. Without it, there is no button for them. A free trial key is only for testing: NVIDIA does not allow it on a site that people really use, or with private data. |
| `SUMMARY_URL`, `SUMMARY_MODEL` | Another AI service that works like OpenAI's, also your own NIM, and its model. Normally NVIDIA's service and `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`. |
| `ADDRESS` | Where the server listens. Normally `127.0.0.1:5173`. |
| `MEDIA_PORT` | The UDP port for video and sound. Normally `5180`. On a real server, open it in the firewall. |
| `MEDIA_IP` | The address where browsers find that port. Normally the address of this computer in your network. On a real server, its public address. |
| `RELAY_PORT` | The TCP port for networks that block UDP. Normally the same number as `MEDIA_PORT`. On a real server, open it in the firewall too. |
| `RELAY_HOST`, `RELAY_CERT`, `RELAY_KEY` | A name that leads to your server, and the files with its certificate and key. With these, the same port also takes TLS, for networks that let only secure websites through. |
| `RELAY_PUBLIC_PORT` | The port that browsers use for TLS, if it is another one. Strict networks let only `443` through, so send that to `RELAY_PORT`. |
| `WEB` | The folder of the website. Normally `web`. |

On a real domain, put a web server with HTTPS in front, because browsers allow the camera only over HTTPS.
It must pass on WebSockets and keep the `Host` header.

## Good to know

- Up to 8 people can be in a call. The person who started it lets the others in. When they leave, the person who has been there longest does.
- With two people, the other person fills the page in up to 1080p at 60 frames per second. With three, the two others are side by side. From four on, everyone has a tile of the same size. A shared screen is big, with the people in a row below.
- On slow internet the bitrate goes down first, then the size of the picture. Sound goes on when video is not possible any more. Below about 50 kbit/s your camera waits by itself, and the sound goes in fewer and longer packets: a voice then needs about 15 kbit/s instead of 60.
- When the internet breaks or changes, such as from Wi-Fi to mobile data, the call repairs itself and goes on where it was. The others see you in the call for a minute meanwhile.
- Beside the clock you see your ping: how long a packet needs to the server and back. The Wi-Fi icon has fewer arcs when the ping is high or much of your sound gets lost.
- Low data, in the smiley menu, turns off all video ("Voice"), or the sound too ("Text"). In a call with someone who chose Text, each voice becomes words on the device of the person who speaks. Only the words go out, end-to-end encrypted like the chat. The others see them as captions, and their device reads them aloud if it has a voice of its own. This needs the files for captions, so on phones, people write in the chat.
- Where UDP is blocked, video and sound go over TCP, or TLS if you set it up. This works by itself, but it is slower when packets get lost.
- All video goes through the server, so it needs good internet: for each person up to about 15 Mbit/s in and 25 Mbit/s out.
- Calls are end-to-end encrypted: the browsers lock video and sound for each other, and the server cannot open them. It still knows who is in a call, when, how loud they are, and their reactions. The keys go through the server too, locked. To be sure that it does not cheat, compare the security code in the smiley menu.
- In the chat, you choose who gets each message: everyone, or one person. Messages are end-to-end encrypted too, and the server cannot tell what they say or whether they are private. They are not saved: people who join later do not see older messages, and they are gone when you leave or load the page again.
- My notes: each person can write their own notes at the right of a call. This is the Notes app from https://notes.sixsevenlabs.in, in a frame that loads only when someone opens it. `NOTES` in `web/my-notes.js` has its address. Alap gives it the names in the call and a key that opens only notes. The notes themselves stay in the browser, and the panel closes with the call. Alap hears only if the browser could not save them: then the panel stays open, so they can be downloaded. The others do not see them, unless you share your whole screen.
- Live captions are in English, and only on computers. They are off until you turn them on in the smiley menu, and only you see them. Your device makes them from the voices it receives, so no other service hears the call. The first time, they load 88 MB, which stays on your disk. They need 200 to 300 MB of memory while they are on, and free it when you turn them off or leave the call. They come from sherpa-onnx (Apache License 2.0) and the model Kroko ASR by Banafo (CC BY-SA), see `web/captions/LICENSE.txt`.
- On computers, you can record a call in the smiley menu. Everyone sees who records, all the time. The video, the sound and a transcript from the captions stay in your browser, never on the server, about 700 MB for an hour. On the first page you can search for names and for what was said. Recordings are locked with a key of your account, which the server gives only to that account, so nobody else who uses the browser can open them. Moving to another Clerk application gives everyone a new account, and old recordings stay locked. Clearing the data of the browser deletes recordings, and Safari may do that after a week without a visit, so save a copy of what you need. A saved copy is a normal file and is not locked.
- Breakout rooms: the host opens up to 4 of them in the smiley menu, and everyone chooses one and can move between them. The host is the person who made the link, or the one who is there longest. You hear, see and write only to the people in your room, and the browsers make new keys for each room, so nobody else can listen. Each room has its own whiteboard, which goes away when the rooms close. When the host brings everyone back, people have 10 seconds to finish. Going to another room stops sharing your screen. The server knows who is in which room.
- You can read the captions in nine other languages. Each sentence that the others say goes through our server to Google's Gemini when it is finished, without who said it, and comes back a few seconds later. That text is not end-to-end encrypted, so everyone sees who translates. We save and log nothing. Google does not train its AI with it. It may keep the text for up to a day, and for up to 90 days when its computers think that someone breaks the rules. One person can translate at most 60 sentences in a minute.
- You can let AI sum up a recorded call: what it was about, what was decided, and who does what. Only when you press the button, the transcript goes through our server to NVIDIA, which may keep it for 30 days. The names of the people are replaced before it leaves your browser, but not other private things that they said. The server saves nothing of it. The summary stays in your browser, locked like the recording. Each account can make 10 in an hour.
- Whiteboard: anyone on a computer or tablet can open it in a call, and it opens for the others too. Phones only show it. When you use a pen on a tablet, only the pen draws, and fingers move the board. It has up to 50 pages, and everyone turns the page together. It has a pen, eraser, shapes, arrows, lines, text, a laser pointer, colors, fill, dashed lines, undo, zoom, and saving as a picture. When someone shares their screen, anyone on a computer or tablet can draw on it, and it is at the same place for everyone. These notes are on the picture in the call, not on the real screen of the person who shares, and go away when the sharing ends. Drawings are end-to-end encrypted. They are gone when the call ends, so save a picture if you need it. A recording shows them as you see them.
- Background blur is off until you choose low, medium or high in the smiley menu. It happens on your device, needs about 80 MB more memory while it is on, and frees it when you turn it off. `web/blur/` has what finds you in the picture, made by Google (Apache License 2.0). Browsers that cannot do it do not show it.
- Screen sharing and picture in picture are only for computers, as browsers on phones and tablets do not have them.
- Dark mode follows your device until you choose in your account at the top right, or in the smiley menu during a call.
- You can schedule a call. Alap makes the link and opens a new event in Google Calendar or Outlook with everything filled in, or saves a file for Apple Calendar and all others. You invite people there. The server saves nothing about it, and Alap cannot see your calendar. Only you can start the call, so the others wait until you open the link.
- A link belongs to the person who made it, and works as often as they want. Nobody else can start a call with it. After everyone has left, the people who were inside can still come back for two minutes. We do not save who made which link: half of its letters are calculated from the account and `RECORDING_SECRET`.
- People can back up their calls, transcripts, summaries and notes to a hidden folder in their own Google Drive, and videos if they want. The browser locks everything first with a random key. The Drive has two locked copies of that key: one opens with their password, and one with their recovery code. The server never sees any of them, and `RECORDING_SECRET` cannot open a backup. So a backup also opens when that secret or the address of the site changes, but nobody can help someone who lost both the password and the code. Once a day, while Alap is open, what is new goes there by itself. For that, the server renews Google's permission, which lasts an hour. It saves nothing: it locks the lasting permission with a key made from `RECORDING_SECRET`, for that one account, and only the browser keeps it. When that secret changes, people say yes to Google once more.
- The last 20 calls are saved in the browser, locked with the same key as recordings. So they stay after you log out, and only your account can read them. You can delete the list when you open the search of your calls. Without `RECORDING_SECRET`, they are not locked, and logging out deletes them.
- `web/privacy.html` and `web/terms.html` are the privacy policy and the terms of alap.sixsevenlabs.in. If you run Alap yourself, write your own. When you change what Alap saves or sends, change them too.
- One person can try at most 30 links in a minute, so guessing a code takes very long.

## Tests

`cargo test --manifest-path server/Cargo.toml` tests the server.
`tests/call.spec.js` tests real calls between browser pages with Playwright. It needs the server on port 5174,
built with `--features test-login`. Never use that feature on a real server, because it accepts any login.
`tests/backup.spec.js` tests the backup with a pretend Google Drive. It needs `GOOGLE_CLIENT_ID=test`, `GOOGLE_CLIENT_SECRET=test` and `GOOGLE_TOKEN_URL=http://127.0.0.1:5192`.

`tests/network.spec.js` tests calls on bad internet, with a slow line that loses packets (`tests/bad-network.js`). It also needs `MEDIA_PORT=5181`.

## License

MIT, see `LICENSE`. The parts made by others in `web/blur/`, `web/captions/` and `web/noise/` keep their own licenses, which are named there.
