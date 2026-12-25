// The hidden folder for Alap in someone's own Google Drive. The browser talks to Google itself, so nothing of this goes
// through our server. We may only see this one folder, and nothing else in the Drive.

const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const FILES = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,size,md5Checksum";

let google = null;
let pass = null; // { token, until }

export const isConnected = () => Boolean(pass) && Date.now() < pass.until;
export const forget = () => (pass = null);

// Before the button is pressed, as a browser lets us open the window of Google only right after a press.
export const prepare = () => (google ??= new Promise((done, fail) => {
  const tag = Object.assign(document.createElement("script"), { src: "https://accounts.google.com/gsi/client", onload: done });
  tag.onerror = () => { google = null; tag.remove(); fail(new Error("Could not reach Google. Check your internet and try again.")); };
  document.head.append(tag);
}));

// Google asks the person, and gives us access for about an hour. Call this directly from a press.
export function connect(client, email) {
  if (isConnected()) return Promise.resolve();
  if (!window.google?.accounts) return prepare().then(() => { throw new Error("Google is ready now. Please press again."); });
  return new Promise((done, fail) => {
    window.google.accounts.oauth2.initTokenClient({
      client_id: client,
      scope: SCOPE,
      login_hint: email,
      callback(answer) {
        if (answer.error || !window.google.accounts.oauth2.hasGrantedAllScopes(answer, SCOPE)) return fail(new Error("Alap needs your yes to save the backup in your Google Drive."));
        pass = { token: answer.access_token, until: Date.now() + (answer.expires_in - 60) * 1000 };
        done();
      },
      error_callback: ({ type }) => fail(new Error(type === "popup_failed_to_open" ? "Your browser blocked the window of Google. Please allow it and press again." : "Google Drive is not connected.")),
    }).requestAccessToken({ prompt: "" });
  });
}

const pause = (time) => new Promise((done) => setTimeout(done, time));

// Tries again when the internet or Google has a problem for a moment. `fine` are more answers that are good.
// `isOpen` is for an upload that began: its address is enough, so it may take longer than our hour.
async function ask(url, options = {}, fine = [], isOpen = false) {
  for (let tries = 0; ; tries++) {
    if (!isOpen && !isConnected()) throw Object.assign(new Error("Google Drive needs your yes again. Press the button once more."), { isOver: true });
    let answer;
    try {
      answer = await fetch(url, { ...options, headers: { ...options.headers, ...(!isOpen && { authorization: `Bearer ${pass.token}` }) } });
    } catch (error) {
      if (tries === 4) throw new Error("The internet broke. What is done stays, so you can go on later.", { cause: error });
      await pause(1000 * 2 ** tries);
      continue;
    }
    if (answer.ok || fine.includes(answer.status)) return answer;
    if (answer.status === 401 && !isOpen) {
      forget();
      continue; // tells it at the top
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
