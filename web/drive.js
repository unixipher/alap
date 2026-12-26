// The hidden folder for Alap in someone's own Google Drive. The browser talks to Google itself, so nothing of this goes
// through our server. We may only see this one folder, and nothing else in the Drive.
//
// Google gives access for an hour. Our server can renew it, with a lasting permission that it locked and that only this
// browser keeps. See server/src/drive.rs. Without that, people say yes each time.

import { token } from "./login.js";
import { owner, readMine, writeMine } from "./recordings.js";
import { setting } from "./summary.js";

const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const FILES = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,size,md5Checksum";

let google = null;
let pass = null; // { token, until }
let lasting = null; // locked by our server
let isLasting = false; // the server can renew it
setting("daily").then((can) => (isLasting = can));

export const isConnected = () => Boolean(pass) && Date.now() < pass.until;
// Also when the hour is over, as we can get a new one without a question.
export const canConnect = () => isConnected() || Boolean(lasting);
export function forget() {
  pass = null;
  lasting = null;
}
export async function load() {
  forget();
  const mine = owner();
  const saved = await readMine("drive");
  if (mine === owner()) lasting = saved;
}
export async function disconnect() {
  forget();
  await writeMine("drive", null);
}

const YES_AGAIN = "Google Drive needs your yes again. Press the button once more.";
const yesAgain = () => Object.assign(new Error(YES_AGAIN), { isOver: true });

// Asks our server, which asks Google
async function permission(path, body) {
  const mine = owner();
  let answer;
  try {
    answer = await fetch(`/drive/${path}`, { method: "POST", headers: { authorization: `Bearer ${await token()}` }, body, signal: AbortSignal.timeout(40_000) });
  } catch (error) {
    throw new Error("Could not reach Alap. Check your internet and try again.", { cause: error });
  }
  if (mine !== owner()) throw new Error("Someone else logged in, so the backup stopped.");
  if (answer.status === 410) {
    await disconnect(); // they took it back, or it got too old
    throw yesAgain();
  }
  if (answer.status === 403) throw new Error("Alap needs your yes to save the backup in your Google Drive.");
  if (!answer.ok) throw new Error("Could not connect Google Drive. Please try again later.");
  const got = await answer.json();
  pass = { token: got.token, until: Date.now() + (got.seconds - 60) * 1000 };
  if (got.lasting) await writeMine("drive", (lasting = got.lasting));
}

let renewing = null;
const renew = () => (renewing ??= permission("renew", lasting).finally(() => (renewing = null)));

// Before the button is pressed, as a browser lets us open the window of Google only right after a press.
export const prepare = () => (google ??= new Promise((done, fail) => {
  const tag = Object.assign(document.createElement("script"), { src: "https://accounts.google.com/gsi/client", onload: done });
  tag.onerror = () => { google = null; tag.remove(); fail(new Error("Could not reach Google. Check your internet and try again.")); };
  document.head.append(tag);
}));

// Google asks the person, if we have no permission yet. Call this directly from a press.
export function connect(client, email) {
  if (isConnected()) return Promise.resolve();
  if (lasting) return renew();
  if (!window.google?.accounts) return prepare().then(() => { throw new Error("Google is ready now. Please press again."); });
  const failed = ({ type }) => new Error(type === "popup_failed_to_open" ? "Your browser blocked the window of Google. Please allow it and press again." : "Google Drive is not connected.");
  const isYes = ({ error, scope }) => !error && (scope ?? "").split(" ").includes(SCOPE);
  const no = () => new Error("Alap needs your yes to save the backup in your Google Drive.");
  if (isLasting) return new Promise((done, fail) => {
    window.google.accounts.oauth2.initCodeClient({
      client_id: client,
      scope: SCOPE,
      include_granted_scopes: false,
      login_hint: email,
      ux_mode: "popup",
      callback: (answer) => (isYes(answer) ? permission("connect", answer.code).then(done, fail) : fail(no())),
      error_callback: (problem) => fail(failed(problem)),
    }).requestCode();
  });
  return new Promise((done, fail) => {
    window.google.accounts.oauth2.initTokenClient({
      client_id: client,
      scope: SCOPE,
      login_hint: email,
      callback(answer) {
        if (!isYes(answer)) return fail(no());
        pass = { token: answer.access_token, until: Date.now() + (answer.expires_in - 60) * 1000 };
        done();
      },
      error_callback: (problem) => fail(failed(problem)),
    }).requestAccessToken({ prompt: "" });
  });
}

const pause = (time) => new Promise((done) => setTimeout(done, time));

// Tries again when the internet or Google has a problem for a moment. `fine` are more answers that are good.
// `isOpen` is for an upload that began: its address is enough, so it may take longer than our hour.
async function ask(url, options = {}, fine = [], isOpen = false) {
  for (let tries = 0; ; tries++) {
    if (!isOpen && !isConnected()) {
      if (!lasting) throw yesAgain();
      await renew();
    }
    let answer;
    try {
      answer = await fetch(url, { ...options, headers: { ...options.headers, ...(!isOpen && { authorization: `Bearer ${pass.token}` }) } });
    } catch (error) {
      if (tries === 4) throw new Error("The internet broke. What is done stays, so you can go on later.", { cause: error });
      await pause(1000 * 2 ** tries);
      continue;
    }
    if (answer.ok || fine.includes(answer.status)) return answer;
    if (answer.status === 401 && !isOpen && tries < 4) {
      pass = null;
      continue; // gets a new one at the top, or tells it
    }
    const why = (await answer.json().catch(() => null))?.error?.errors?.[0]?.reason ?? "";
    if (why === "storageQuotaExceeded") throw new Error("Your Google Drive is full. Make some room, or leave out the videos.");
    const later = answer.status === 429 || answer.status >= 500 || /rateLimitExceeded/i.test(why);
    if (!later || tries === 4) throw new Error(`Google Drive does not answer as it should (${answer.status} ${why}).`);
    await pause(1000 * 2 ** tries);
  }
}

// All files, by their name: { id, size, md5Checksum }
export async function list() {
  const all = new Map();
  let next = "";
  do {
    const query = new URLSearchParams({ spaces: "appDataFolder", pageSize: "1000", fields: `nextPageToken,files(${FIELDS})`, ...(next && { pageToken: next }) });
    const { files, nextPageToken } = await (await ask(`${FILES}?${query}`)).json();
    for (const file of files) if (!all.has(file.name)) all.set(file.name, file);
    next = nextPageToken;
  } while (next);
  return all;
}

const about = (name) => JSON.stringify({ name, parents: ["appDataFolder"] });

export async function save(name, data, old) {
  if (old) {
    return (await ask(`${UPLOAD}/${old.id}?uploadType=media&fields=${FIELDS}`, { method: "PATCH", headers: { "content-type": "application/octet-stream" }, body: data })).json();
  }
  const line = `alap${crypto.randomUUID()}`;
  const words = new TextEncoder();
  const start = words.encode(`--${line}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${about(name)}\r\n--${line}\r\ncontent-type: application/octet-stream\r\n\r\n`);
  const end = words.encode(`\r\n--${line}--`);
  const body = new Uint8Array(start.length + data.length + end.length);
  body.set(start);
  body.set(data, start.length);
  body.set(end, start.length + data.length);
  return (await ask(`${UPLOAD}?uploadType=multipart&fields=${FIELDS}`, { method: "POST", headers: { "content-type": `multipart/related; boundary=${line}` }, body })).json();
}

// A big file in parts. All but the last must have a size that 256 KB fits into. `parts` gives { data, isLast }.
export async function saveBig(name, parts, step) {
  const begun = await ask(`${UPLOAD}?uploadType=resumable&fields=${FIELDS}`, { method: "POST", headers: { "content-type": "application/json; charset=UTF-8" }, body: about(name) });
  const place = begun.headers.get("location");
  let from = 0;
  for await (const { data, isLast } of parts) {
    const to = from + data.length;
    const answer = await ask(place, { method: "PUT", headers: { "content-range": `bytes ${from}-${to - 1}/${isLast ? to : "*"}` }, body: data }, [308], true);
    from = to;
    step(data.length);
    if (isLast) return answer.json();
  }
}

export const read = async ({ id }, from, to) =>
  new Uint8Array(await (await ask(`${FILES}/${id}?alt=media`, to === undefined ? {} : { headers: { range: `bytes=${from}-${to - 1}` } })).arrayBuffer());
export const remove = ({ id }) => ask(`${FILES}/${id}`, { method: "DELETE" }, [404]);
