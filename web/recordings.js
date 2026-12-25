// Recorded calls with their transcripts, and the list of recent calls. They stay in this browser, in its own database, and never go to our server.
//
// Everything is locked with a key that belongs to one account. Our server gives that key only to someone who is
// logged in with that account, and this page never saves it. So after a login with another account, the
// recordings are still on the disk, but nobody can open them, or see whose they are.

import { token } from "./login.js";

const NAME = "alap";
const BATCH = 8; // pieces to read at once
const words = new TextEncoder();

let account = null; // { owner, key, notes } of the person who is logged in
let turn = 0; // goes up when someone logs in or out
let opened = null;
let unlocking = null;

function database() {
  return (opened ??= new Promise((done, fail) => {
    const asked = indexedDB.open(NAME, 1);
    asked.onupgradeneeded = () => {
      asked.result.createObjectStore("calls", { keyPath: "id" }).createIndex("owner", "owner");
      asked.result.createObjectStore("pieces"); // [id of the call, number] -> a locked piece of the video
    };
    asked.onsuccess = () => {
      asked.result.onversionchange = () => { asked.result.close(); opened = null; };
      done(asked.result);
    };
    asked.onerror = () => { opened = null; fail(asked.error); };
  }));
}

const answer = (asked) => new Promise((done, fail) => {
  asked.onsuccess = () => done(asked.result);
  asked.onerror = () => fail(asked.error);
});

// Runs `work` with both parts of the database, and returns when everything is on the disk.
async function change(work) {
  const all = (await database()).transaction(["calls", "pieces"], "readwrite");
  await new Promise((done, fail) => {
    all.oncomplete = done;
    all.onerror = all.onabort = () => fail(all.error ?? new Error("Could not save"));
    work(all.objectStore("calls"), all.objectStore("pieces"));
  });
}

// ---------- the key ----------

// Returns whether this person can record.
export const unlock = () => (unlocking = getKey());

async function getKey() {
  const mine = ++turn;
  account = null;
  const response = await fetch("/recording-key", { method: "POST", headers: { authorization: `Bearer ${await token()}` } });
  if (!response.ok) return false;
  const base = await crypto.subtle.importKey("raw", await response.arrayBuffer(), "HKDF", false, ["deriveKey", "deriveBits"]);
  const use = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: words.encode(`alap ${info}`) });
  const key = await crypto.subtle.deriveKey(use("lock"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // Tells which recordings are ours, without telling who we are
  const mark = async (info) => Array.from(new Uint8Array(await crypto.subtle.deriveBits(use(info), base, 128)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const owner = await mark("owner");
  const notes = { key: await crypto.subtle.deriveKey(use("notes lock"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]), owner: await mark("notes owner") };
  if (mine !== turn) return false;
  account = { key, owner, notes };
  return true;
}

// What the Notes app needs to open your notes. It is another key, so it cannot open recordings with it.
export async function notesAccount() {
  await unlocking?.catch(() => {});
  return account?.notes ?? null;
}

export function forget() {
  turn++;
  account = null;
}

// `place` says what this is, so nobody can put a piece in the place of another one.
async function lock({ key }, place, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: words.encode(place) }, key, data) };
}
const open = ({ key }, place, { iv, data }) =>
  crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: words.encode(place) }, key, data);

// ---------- recent calls ----------
//
// The list is small, so it is in localStorage, and each account has its own. It is still there after a logout.
// Without a key, such as when the server has no secret, it is not locked, and a logout deletes it.

const bytes = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
const text = (data) => btoa(String.fromCharCode(...new Uint8Array(data)));

async function readRecent({ owner, key }) {
  const saved = localStorage[`recent ${owner}`];
  if (!saved) return [];
  try {
    const [iv, data] = saved.split(" ").map(bytes);
    return JSON.parse(new TextDecoder().decode(await open({ key }, "recent", { iv, data })));
  } catch (error) {
    console.warn("Could not open the recent calls", error);
    return [];
  }
}

function readUnlocked() {
  try {
    return JSON.parse(localStorage.recent) ?? [];
  } catch {
    return [];
  }
}

// Changes the list with `work`, and returns it, or null when someone else is logged in by now.
export async function changeRecent(work = (calls) => calls) {
  const mine = turn;
  await unlocking?.catch(() => {});
  // Two tabs must not write at the same time.
  return navigator.locks.request("alap recent", async () => {
    if (mine !== turn) return null;
    const who = account;
    if (!who) {
      const calls = work(readUnlocked());
      localStorage.recent = JSON.stringify(calls);
      return calls;
    }
    // Calls from before there was a lock, or from a moment without a key
    const locked = await readRecent(who);
    const loose = readUnlocked().filter(({ id }) => !locked.some((past) => past.id === id));
    const calls = work([...locked, ...loose].sort((a, b) => b.at - a.at));
    const { iv, data } = await lock(who, "recent", words.encode(JSON.stringify(calls)));
    localStorage[`recent ${who.owner}`] = `${text(iv)} ${text(data)}`;
    localStorage.removeItem("recent");
    return mine === turn ? calls : null;
  });
}

// At once, so nothing is left when the page closes right after this
export function clearRecent() {
  localStorage.removeItem("recent");
  if (!account) return;
  localStorage.removeItem(`recent ${account.owner}`);
  noteDeleted(account, (now) => ({ ...now, cleared: Date.now() }));
}

// ---------- saving ----------

// Saves a call while it goes on, so a crash loses only the last seconds.
// `info` is { room, names, at, seconds, type, size, lines: [{ at, name, text }] }
export function newRecording(info) {
  const mine = account;
  if (!mine) throw new Error("Log in again to record");
  const id = crypto.randomUUID();
  let count = 0;
  return {
    id,
    async save(piece) {
      const place = count;
      if (piece) count++;
      const video = piece && (await lock(mine, `${id} ${place}`, piece));
      const about = await lock(mine, `${id} about`, words.encode(JSON.stringify(info)));
      await change((calls, pieces) => {
        if (video) pieces.put(video, [id, place]);
        calls.put({ id, owner: mine.owner, about });
      });
    },
  };
}

// A summary has its own place, so making one never writes the rest again.
export async function saveSummary(id, summary) {
  const mine = account;
  if (!mine) throw new Error("Log in with the account that recorded this");
  const locked = await lock(mine, `${id} summary`, words.encode(JSON.stringify(summary)));
  await change((calls) => {
    // It may be deleted by now, or belong to someone else who logged in meanwhile
    calls.get(id).onsuccess = ({ target }) => target.result?.owner === mine.owner && calls.put({ ...target.result, summary: locked });
  });
}

export async function remove(id) {
  const mine = account;
  await change((calls, pieces) => {
    calls.delete(id);
    pieces.delete(IDBKeyRange.bound([id], [id, []]));
  });
  if (mine) noteDeleted(mine, ({ calls, ...rest }) => ({ ...rest, calls: [...calls, id] }));
}

// ---------- for the backup ----------
//
// See backup.js. What you delete here gets deleted there too, with the next backup.

export const owner = () => account?.owner;
export function deleted() {
  const none = { calls: [], cleared: 0 };
  try {
    return { ...none, ...JSON.parse(localStorage[`deleted ${account.owner}`]) };
  } catch {
    return none;
  }
}
function noteDeleted(who, work) {
  if (who === account) localStorage[`deleted ${who.owner}`] = JSON.stringify(work(deleted()));
}
export function forgetDeleted(gone, cleared) {
  if (account) noteDeleted(account, (now) => ({ calls: now.calls.filter((id) => !gone.includes(id)), cleared: now.cleared > cleared ? now.cleared : 0 }));
}

// Something small that only this account can read here
export async function readMine(name) {
  await unlocking?.catch(() => {});
  const mine = account;
  const saved = mine && localStorage[`${name} ${mine.owner}`];
  if (!saved) return null;
  try {
    const { iv, data } = JSON.parse(saved);
    return JSON.parse(new TextDecoder().decode(await open(mine, name, { iv: bytes(iv), data: bytes(data) })));
  } catch (error) {
    console.warn(`Could not open: ${name}`, error);
    return null;
  }
}
export async function writeMine(name, value) {
  const mine = account;
  if (!mine) throw new Error("Please log in again.");
  if (value === null) return localStorage.removeItem(`${name} ${mine.owner}`);
  const { iv, data } = await lock(mine, name, words.encode(JSON.stringify(value)));
  const letters = Array.from(new Uint8Array(data), (byte) => String.fromCharCode(byte)).join("");
  localStorage[`${name} ${mine.owner}`] = JSON.stringify({ iv: text(iv), data: btoa(letters) });
}

export async function* pieces(id) {
  const mine = account;
  for (let n = 0; ; n++) {
    const locked = await answer((await database()).transaction("pieces").objectStore("pieces").get([id, n]));
    if (mine !== account || !mine) throw new Error("Log in with the account that recorded this");
    if (!locked) return;
    yield new Uint8Array(await open(mine, `${id} ${n}`, locked));
  }
}

// A call from the backup. Its video may come later, or never.
export async function bringBack({ id, ...info }, summary) {
  const mine = account;
  if (!mine) throw new Error("Please log in again.");
  const about = await lock(mine, `${id} about`, words.encode(JSON.stringify(info)));
  const extra = summary ? { summary: await lock(mine, `${id} summary`, words.encode(JSON.stringify(summary))) } : {};
  await change((calls) => calls.put({ id, owner: mine.owner, about, ...extra }));
  noteDeleted(mine, (now) => ({ ...now, calls: now.calls.filter((gone) => gone !== id) }));
}
export async function bringVideo({ id, ...info }, parts) {
  const mine = account;
  if (!mine) throw new Error("Please log in again.");
  await change((calls, pieces) => pieces.delete(IDBKeyRange.bound([id], [id, []]))); // half of it, from before
  let n = 0;
  for await (const part of parts) {
    const piece = await lock(mine, `${id} ${n}`, part);
    await change((calls, pieces) => pieces.put(piece, [id, n]));
    n++;
  }
  const about = await lock(mine, `${id} about`, words.encode(JSON.stringify(info)));
  await change((calls) => (calls.get(id).onsuccess = ({ target }) => target.result?.owner === mine.owner && calls.put({ ...target.result, about })));
}

// ---------- reading ----------

// All recordings of this account, the newest first.
export async function list() {
  const mine = account;
  if (!mine) return [];
  const calls = (await database()).transaction("calls").objectStore("calls");
  const found = await Promise.all((await answer(calls.index("owner").getAll(mine.owner))).map(async ({ id, about, summary }) => {
    const read = async (place, locked) => JSON.parse(new TextDecoder().decode(await open(mine, `${id} ${place}`, locked)));
    try {
      return { ...(await read("about", about)), id, summary: summary && (await read("summary", summary).catch(() => null)) };
    } catch (error) {
      console.warn("Could not open a recording", error);
    }
  }));
  return mine === account ? found.filter(Boolean).sort((a, b) => b.at - a.at) : [];
}

// The whole video. The browser puts big ones on the disk, so this reads and opens only a few pieces at once.
export async function video({ id, type }) {
  const mine = account;
  const parts = [];
  for (let from = 0; ; from += BATCH) {
    const pieces = (await database()).transaction("pieces").objectStore("pieces");
    const locked = await answer(pieces.getAll(IDBKeyRange.bound([id, from], [id, from + BATCH - 1])));
    if (mine !== account || !mine) throw new Error("Log in with the account that recorded this");
    parts.push(new Blob(await Promise.all(locked.map((piece, n) => open(mine, `${id} ${from + n}`, piece)))));
    if (locked.length < BATCH) return new Blob(parts, { type });
  }
}
