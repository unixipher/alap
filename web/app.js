// The pages. `show(page)` decides which one is visible.
//
// You start a call and get a link such as ourdomain.com/abc-defg-hij. Whoever opens it asks to join, and you let
// them in. The link stays yours, so you can start a call with it again later, and nobody else can.

import { canBlur } from "./blur.js";
import { Call, openCamera, SLOTS } from "./call.js";
import { Captions, captionsAreHere } from "./captions.js";
import * as chat from "./chat.js";
import * as myNotes from "./my-notes.js";
import * as ownPicture from "./own-picture.js";
import { initials, paint } from "./paint.js";
import * as account from "./login.js";
import * as backup from "./backup.js";
import * as drive from "./drive.js";
import * as sound from "./sound.js";
import * as watch from "./watch.js";
import { Recorder, canRecord } from "./record.js";
import * as recordings from "./recordings.js";
import { available as can, setting } from "./summary.js";
import { LANGUAGES, translate } from "./translate.js";
import * as rooms from "./rooms.js";
import * as schedule from "./schedule.js";

let small = null; // the small window, when the call is in it
const $ = (id) => document.getElementById(id) ?? small?.document.getElementById(id);
const TITLE = document.title; // search engines read it too

let me = null;
let call = null; // your camera and the connection
let room = null; // the call you are in
let stopWatching = null;
let busy = false;
let board = null; // the whiteboard, when somebody draws. See board.js

// ---------- small helpers ----------

// An iPad says it is a Mac, but no Mac has a touch screen. An Android tablet can say it is a Linux computer,
// but those have a mouse or a touchpad, even with a touch screen.
const isMobile = /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  || (/Linux/.test(navigator.userAgent) && matchMedia("(pointer: coarse)").matches);

// A phone is too small to draw on. A tablet is big enough, and may have a pen.
const onlyWatches = isMobile && Math.min(screen.width, screen.height) < 600;

function show(page) {
  document.body.dataset.page = page;
  toggleAccount(false);
  fitRecent();
}

function say(text) {
  document.querySelectorAll(".message").forEach((p) => (p.textContent = text));
  fitRecent();
}

function icon(button, name, label, pressed) {
  button.querySelector("use").setAttribute("href", `#i-${name}`);
  button.setAttribute("aria-label", label);
  button.title = label;
  if (pressed !== undefined) button.setAttribute("aria-pressed", pressed);
}

// Runs a button that takes a moment, and ignores more clicks until it is done.
function whenPressed(button, action, onError = (error) => console.warn(error)) {
  button.onclick = async () => {
    if (busy) return;
    busy = button.disabled = true;
    try {
      await action();
    } catch (error) {
      onError(error);
    }
    busy = button.disabled = false;
    drawButtons();
  };
}

function explain(error) {
  console.error(error);
  say(error.constructor === Error ? error.message : "Something went wrong. Please try again.");
}

// ---------- dark mode ----------
//
// It follows the device until you choose. index.html sets it first, before anything is drawn.

const deviceIsDark = matchMedia("(prefers-color-scheme: dark)");

function drawTheme() {
  const theme = localStorage.theme ?? (deviceIsDark.matches ? "dark" : "light");
  const isDark = theme === "dark";
  for (const page of [document, small?.document]) if (page) page.documentElement.dataset.theme = theme;
  document.querySelector("meta[name=theme-color]").content = getComputedStyle(document.body).getPropertyValue("--canvas").trim();
  $("theme-name").textContent = isDark ? "Light mode" : "Dark mode";
  icon($("theme"), isDark ? "sun" : "moon", $("theme-name").textContent);
  $("dark").setAttribute("aria-pressed", isDark);
  board?.draw();
  myNotes.setTheme(theme);
}
$("notes-link").href = myNotes.NOTES;
if (myNotes.areApart) $("notes-link").onclick = (event) => {
  event.preventDefault();
  myNotes.meetNotes().catch(explain);
};
$("theme").onclick = $("dark").onclick = () => {
  localStorage.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  drawTheme();
};
deviceIsDark.onchange = drawTheme;
drawTheme();

// ---------- account ----------

function toggleAccount(open) {
  $("account").hidden = !open;
  $("me").setAttribute("aria-expanded", open);
}
$("me").onclick = () => toggleAccount($("account").hidden);
document.addEventListener("click", (e) => {
  if (!e.target.closest("#account, #me")) toggleAccount(false);
});
document.addEventListener("keydown", (e) => e.key === "Escape" && toggleAccount(false));

$("to-cards").onclick = () => {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  $("cards").scrollIntoView({ behavior: still ? "auto" : "smooth" });
};
for (const id of ["google", "google-too"]) whenPressed($(id), () => { say(""); return account.login(); }, explain);
whenPressed($("logout"), () => {
  localStorage.removeItem("recent"); // only what is not locked
  return account.logout();
});

// ---------- links ----------

const isCode = (text) => /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(text);
const roomInLink = () => (isCode(location.pathname.slice(1)) ? location.pathname.slice(1) : null);
const forgetLink = () => history.replaceState(null, "", "/" + location.search);

function openFirstPage() {
  stopWatching?.();
  stopWatching = null;
  const id = roomInLink();
  if (!id) return goHome();
  // You were in this call, and the page was loaded again.
  const wasInside = sessionStorage.room === id;
  $("join-title").textContent = wasInside ? "Continue your call?" : "Video call";
  $("join-text").textContent = wasInside ? "The link still works." : "One moment...";
  $("enter").disabled = !wasInside;
  show("join");
  if (wasInside) return;
  stopWatching = rooms.watchRoom(id, me.name, (names, problem, mine) => {
    if (call) return;
    const full = names.length > SLOTS;
    $("enter").disabled = busy || !(names.length || mine) || full;
    $("join-title").textContent = names.length ? `Join ${list(names)}?` : mine ? "Start your call again?" : "Nobody is here yet";
    $("join-text").textContent = problem
      ?? (full ? "This call is full."
        : mine ? (names.length ? "This is your link, so you can go in." : "This is your link. It works as often as you want.")
        : names.length ? "They will let you in."
        : "Only the person who made this link can start the call. Keep this page open, and you can join when they do.");
  });
}

function goHome() {
  watch.close();
  forgetLink();
  drawRecent();
  show("home");
  saveQuietly();
}

can("schedule").then((yes) => ($("later").hidden = !yes));
whenPressed($("schedule-call"), () => {
  say("");
  show("schedule");
  schedule.open().catch(explain); // you can fill in the rest meanwhile
}, explain);
$("schedule-back").onclick = () => { say(""); goHome(); };

addEventListener("popstate", () => me && !call && openFirstPage());

// A call ID is the last part of a link. The whole link works too.
$("by-id").onsubmit = (event) => {
  event.preventDefault();
  const id = $("call-id").value.trim().toLowerCase().match(/(?:^|\/)([a-z]{3})-?([a-z]{4})-?([a-z]{3})\/?$/)?.slice(1).join("-");
  if (!id) return say("A call ID has 10 letters, such as abc-defg-hij.");
  say("");
  $("call-id").value = "";
  history.pushState(null, "", `/${id}${location.search}`);
  openFirstPage();
};

// ---------- recent calls ----------
//
// They are saved only in this browser, locked for each account: [{ id, names, at }]. See recordings.js.

const FEW = 3;
const HALF_DAY = 12 * 3600_000; // a call with the same link after this long is another call
let allCalls = false;
let recent = []; // the recent calls of this account
let clearing = false; // we ask if they want to delete the list
let recorded = []; // the recordings of this account
let shown = 0;

function withCall(calls, id, names) {
  const old = calls.find((past) => past.id === id && Date.now() - past.at < HALF_DAY);
  const everyone = [...new Set([...(old?.names ?? []), ...names])];
  const others = calls.filter((past) => past.id !== id);
  return [{ id, names: everyone, at: old?.at ?? Date.now() }, ...others].slice(0, 20);
}

function changeRecent(work = (calls) => calls) {
  recent = work(recent);
  recordings.changeRecent(work).then((calls) => {
    if (!calls) return;
    recent = calls;
    if (document.body.dataset.page === "home") drawRecent();
  }).catch((error) => console.warn("Recent calls:", error));
}
const remember = (id, names) => changeRecent((calls) => withCall(calls, id, names));

const dayOf = (at) => {
  const day = new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return `${day} \u2022 ${new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};

// Calls and recordings in one list. A call that was recorded is there once, and more recordings of it have their own line.
function pastCalls() {
  const left = [...recorded];
  const calls = recent.map((past) => {
    const n = left.findLastIndex(({ room, at }) => room === past.id && at >= past.at - 60_000 && at - past.at < HALF_DAY);
    return { ...past, recording: n < 0 ? null : left.splice(n, 1)[0] };
  });
  return [...calls, ...left.map((recording) => ({ names: recording.names, at: recording.at, recording }))].sort((a, b) => b.at - a.at);
}

// Every word must be in the names, the day, or one line of the transcript.
function search(calls, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return calls;
  const has = (where) => words.every((word) => where.toLowerCase().includes(word));
  return calls.flatMap((past) => {
    const line = past.recording?.lines.find((line) => has(`${line.name} ${line.text}`));
    const found = line && words.some((word) => line.text.toLowerCase().includes(word)) ? line : null;
    return found || has(`${list(past.names)} ${dayOf(past.at)}`) ? [{ ...past, line: found }] : [];
  });
}

// A long line starts just before the first word that was found.
function around(text, wanted) {
  const all = text.toLowerCase();
  const at = Math.min(...wanted.toLowerCase().split(/\s+/).filter(Boolean).map((word) => all.indexOf(word)).filter((n) => n >= 0));
  const from = at > 40 ? text.lastIndexOf(" ", at - 25) + 1 : 0;
  return from ? `...${text.slice(from)}` : text;
}

function drawRecent() {
  const all = pastCalls();
  const calls = allCalls ? search(all, $("find").value) : all.slice(0, FEW);
  shown = all.length;
  $("recent").hidden = !all.length;
  $("home").classList.toggle("all", allCalls);
  $("finder").hidden = !allCalls;
  $("open-find").hidden = allCalls;
  $("clear-calls").hidden = !allCalls || clearing || !recent.length;
  $("clear-ask").hidden = !clearing;
  $("nothing").hidden = calls.length > 0;
  $("calls").replaceChildren(...calls.map(({ id, names, at, recording, line }) => {
    const row = $("past-call").content.cloneNode(true).firstElementChild;
    const title = list(names);
    row.querySelector("strong").textContent = title;
    row.querySelector(".quiet").textContent = dayOf(at) + (recording ? ` \u2022 Recorded ${watch.time(recording.seconds)}` : "");
    const said = row.querySelector(".said");
    said.hidden = !line;
    if (line) said.textContent = `${line.name}: ${around(line.text, $("find").value)}`;
    row.classList.toggle("recorded", Boolean(recording));
    const [play, again] = row.querySelectorAll("button");
    play.hidden = !recording;
    play.setAttribute("aria-label", `Watch the recording: ${title}`);
    play.onclick = () => openRecording(recording, title, line);
    again.parentElement.hidden = !isCode(id); // links had four letters before
    again.setAttribute("aria-label", `Join again: ${title}`);
    whenPressed(again, () => enter(id, "back"), explain);
    return row;
  }));
  fitRecent();
}

// The first page never scrolls, so it shows only the calls that have room. "View all" shows the others in a list.
function fitRecent() {
  const home = $("home");
  const rows = [...$("calls").children];
  rows.forEach((row) => (row.hidden = false));
  $("view-all").hidden = allCalls || shown <= FEW;
  if (allCalls) return;
  while (rows.length && home.scrollHeight > home.clientHeight) {
    rows.pop().hidden = true;
    $("view-all").hidden = false;
  }
}
addEventListener("resize", fitRecent);
document.fonts?.ready.then(fitRecent);

function askToClear(yes) {
  clearing = yes;
  drawRecent();
}
$("clear-calls").onclick = () => { askToClear(true); $("keep-calls").focus(); };
$("keep-calls").onclick = () => { askToClear(false); $("clear-calls").focus(); };
$("clear-now").onclick = () => {
  recent = [];
  recordings.clearRecent();
  showAll(false);
};

function showAll(yes) {
  allCalls = yes;
  clearing = false;
  $("find").value = "";
  drawRecent();
}
$("view-all").querySelector("button").onclick = () => showAll(true);
$("open-find").onclick = () => { showAll(true); $("find").focus(); };
$("close-find").onclick = () => { showAll(false); $("open-find").focus(); };
$("find").oninput = drawRecent;
$("find").onkeydown = ({ key }) => key === "Escape" && $("close-find").click();

// ---------- recordings ----------

let mayRecord = false;

// Only the account that made a recording gets the key for it.
async function unlockRecordings() {
  const mine = me;
  try {
    mayRecord = false;
    const unlocked = recordings.unlock();
    changeRecent(); // reads them
    mayRecord = (await unlocked) && canRecord && !isMobile;
    await backup.load();
    saveQuietly();
    await loadRecordings();
  } catch (error) {
    console.warn("Recordings:", error);
  }
  if (me === mine) $("record-option").hidden = !mayRecord;
}

async function loadRecordings() {
  const mine = me;
  const found = await recordings.list();
  if (me !== mine) return;
  recorded = found;
  if (document.body.dataset.page === "home") drawRecent();
}

function lockRecordings() {
  myNotes.forget();
  backup.forget();
  recordings.forget();
  recent = [];
  clearing = false;
  recorded = [];
  mayRecord = false;
  watch.close();
}

function openRecording(recording, title, line) {
  show("watch");
  watch.open(recording, title, dayOf(recording.at), line, async (wasDeleted) => {
    watch.close();
    show("home");
    if (wasDeleted) await loadRecordings();
    drawRecent();
  });
}

// ---------- the backup in Google Drive ----------
//
// See backup.js. The step on the page is "start", "new", "code", "open", "busy" or "ready".

const step = (name) => ($("backup").dataset.step = name);
const KINDS = ["calls", "notes", "videos"];
let changing = false; // they choose another password
let sure = null; // what happens after a yes
let isBusy = false; // not `busy`, as you can start a call while a backup goes on

const ofCall = () => new Promise((done) => {
  const look = () => (call ? setTimeout(look, 2000) : done()); // a call needs the internet more
  look();
});
const sizeOf = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
const many = (count, name) => `${count} ${name}${count === 1 ? "" : "s"}`;

function drawBackup() {
  $("backup-text").textContent = backup.isOn()
    ? "Connect Google Drive once more to save what is new, or to restore something."
    : "Keep your calls, transcripts, summaries and notes in your own Google Drive, so a new phone or computer has them too.";
  const last = backup.last();
  $("backup-last").textContent = last ? `Last backup: ${dayOf(last)}${backup.videosLeft() ? `, without ${many(backup.videosLeft(), "video")}` : ""}` : "Nothing is saved yet.";
  for (const what of KINDS) $(`save-${what}`).checked = backup.wants(what);
  $("back-up").disabled = !KINDS.some(backup.wants);
  $("save-daily").checked = backup.isDaily();
  const size = recorded.reduce((sum, one) => sum + (one.noVideo ? 0 : one.size), 0);
  $("videos-size").textContent = size ? `${sizeOf(size)} on this device` : "There are none on this device";
}
function showStep(name) {
  if (name === "start" && !drive.canConnect()) drive.prepare().catch(explain);
  askSure(null);
  drawBackup();
  step(name);
  $("backup").querySelector(`[data-for="${name}"] input:not([hidden])`)?.focus();
}
const showProgress = (text, part) => {
  if ($("backup").dataset.step !== "busy") step("busy");
  if ($("backup-step").textContent !== text) $("backup-step").textContent = text;
  $("backup-part").value = part;
};
// `isDirect` is for an action that opens a tab, as a browser allows that only right after the press.
function askSure(text, action, deletes = true, isDirect = false, otherwise = null) {
  sure = text && { action, isDirect, otherwise };
  icon($("backup-yes"), "check", deletes ? "Yes, delete it for good" : "Yes");
  $("backup-yes").classList.toggle("stop", deletes);
  $("backup-yes").classList.toggle("main", !deletes);
  $("backup-ask").hidden = !text;
  $("backup-ask").querySelector("span").textContent = text ?? "";
  if (text) $("backup-no").focus();
}

// Whatever happens, the page ends where the next press makes sense.
async function withDrive(work) {
  if (isBusy) return;
  isBusy = true;
  say("");
  const mine = me;
  try {
    await drive.connect(driveClient, me.email); // at once, or the browser blocks the window
    await work();
  } catch (error) {
    if (me !== mine) return;
    const now = $("backup").dataset.step;
    if (error.isGone || !drive.canConnect() || (now === "busy" && !backup.isOn())) showStep("start");
    else if (now === "busy") showStep("ready");
    explain(error);
  } finally {
    isBusy = false;
  }
}

let driveClient = null;
setting("daily").then((can) => {
  $("daily").hidden = !can;
  $("hourly").hidden = can;
  $("daily-notes").hidden = !can || !myNotes.areApart;
});
setting("backup").then((client) => {
  driveClient = client;
  $("to-backup-label").hidden = !client;
});

$("to-backup").onclick = () => {
  say("");
  changing = false;
  show("backup");
  showStep(backup.isWorking() ? "busy" : drive.canConnect() && backup.isOn() ? "ready" : "start");
};
$("backup-back").onclick = () => {
  if (changing) {
    changing = false;
    return showStep("ready");
  }
  $("recovery").replaceChildren();
  for (const id of ["new-password", "same-password", "backup-secret"]) $(id).value = "";
  say("");
  goHome();
};

$("connect-drive").onclick = () => withDrive(async () => {
  const found = await backup.look();
  if (found === "new") showStep("new");
  else if (found === "locked") showStep("open");
  else await saveBackup();
});

async function saveBackup(hasAllNotes = !myNotes.areApart || !backup.wants("notes")) {
  showProgress("Saving your calls...", 0);
  const { notesMissing } = await backup.backUp(showProgress, ofCall);
  showStep("ready");
  if (notesMissing) say("Your notes could not be read, so they are not in this backup. Please try again later.");
  else if (!hasAllNotes) askSure("Save what you wrote in the Notes app too?", async () => {
    if (await myNotes.meetNotes({ close: true })) return withDrive(() => saveBackup(true));
    say("The Notes app did not answer. Please try again.");
  }, false, true);
}

function showCode(code) {
  $("recovery").replaceChildren(...backup.inGroups(code).split("-").flatMap((part, n) => [n ? "- " : "", Object.assign(document.createElement("span"), { textContent: part })]).filter(Boolean));
  $("recovery").dataset.code = backup.inGroups(code);
  showStep("code");
}
$("backup-new").onsubmit = (event) => {
  event.preventDefault();
  const password = $("new-password").value;
  if (password.length < backup.SHORTEST) return say(`Please take ${backup.SHORTEST} letters or more.`);
  if (password !== $("same-password").value) return say("The two passwords are not the same.");
  return withDrive(async () => {
    showProgress("Making your key...", 0);
    const code = await (changing ? backup.changePassword(password) : backup.create(password));
    for (const id of ["new-password", "same-password"]) $(id).value = "";
    showCode(code);
  });
};
$("copy-code").onclick = async () => {
  await navigator.clipboard.writeText($("recovery").dataset.code).catch(explain);
  icon($("copy-code"), "check", "Copied");
  setTimeout(() => icon($("copy-code"), "copy", "Copy the code"), 2000);
};
$("save-code").onclick = () => {
  const text = `The recovery code of your Alap backup (${me.email})\n\n${$("recovery").dataset.code}\n\nWhoever has this code and your Google Drive can open the backup. Keep it in a safe place.\n`;
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  Object.assign(document.createElement("a"), { href: url, download: "alap-recovery-code.txt" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};
$("code-saved").onclick = () => withDrive(async () => {
  $("recovery").replaceChildren();
  delete $("recovery").dataset.code;
  if (changing) {
    changing = false;
    return showStep("ready");
  }
  await saveBackup();
});

async function bringBack(withVideos) {
  showProgress("Restoring your calls and notes...", 0);
  const found = await backup.restore(showProgress, ofCall, withVideos);
  changeRecent();
  await loadRecordings();
  showStep("ready");
  const parts = [found.past && many(found.past, "past call"), found.calls && many(found.calls, "recording"), found.notes && many(found.notes, "note"), found.videos && many(found.videos, "video")].filter(Boolean);
  $("backup-last").textContent = parts.length ? `Restored: ${list(parts)}.` : "Everything is on this device already.";
  if (found.broken) say(`${many(found.broken, "file")} of the backup could not be opened.`);
  else if (found.notesMissing) say("Your notes were not restored, as the Notes app did not answer. Please try again later.");
  else if (found.lost) say(`${many(found.lost, "video")} never came into the backup. On the device that recorded it, check "Videos" and back up again.`);
  const askVideos = () => found.left && askSure(`Restore ${many(found.left, "video")} too? ${sizeOf(found.size)}`, () => bringBack(true), false);
  // Safari has them only for calls until now, and not in the Notes app.
  if (myNotes.areApart && found.allNotes.length && !withVideos) askSure(`Show ${many(found.allNotes.length, "note")} in the Notes app too?`, async () => {
    const worked = await myNotes.meetNotes({ back: found.allNotes });
    if (!worked) say("The Notes app did not answer. Please try again.");
    askVideos();
  }, false, true, askVideos);
  else askVideos();
}
$("backup-open").onsubmit = (event) => {
  event.preventDefault();
  const secret = $("backup-secret").value;
  if (!secret) return;
  return withDrive(async () => {
    showProgress("Opening your backup...", 0);
    try {
      await backup.unlock(secret);
    } catch (error) {
      showStep("open");
      throw error;
    }
    $("backup-secret").value = "";
    await bringBack(false);
  });
};
$("back-up").onclick = () => withDrive(() => saveBackup());
$("bring-back").onclick = () => withDrive(() => bringBack(false));
for (const what of KINDS) $(`save-${what}`).onchange = async ({ target }) => {
  await backup.setWants(what, target.checked);
  drawBackup();
};
$("save-daily").onchange = ({ target }) => backup.setDaily(target.checked);
$("new-key").onclick = () => { changing = true; say(""); showStep("new"); };
const deleteAll = async () => {
  showProgress("Deleting the backup...", 0);
  await backup.removeAll();
  showStep("start");
};
$("delete-backup").onclick = () => askSure("Delete the backup for good? What is on this device stays.", deleteAll);
$("lost-both").onclick = () => askSure("Then nobody can open it. Delete it, and start a new one?", deleteAll);
$("backup-no").onclick = () => {
  const { otherwise } = sure;
  askSure(null);
  otherwise?.();
};
$("backup-yes").onclick = () => {
  const { action, isDirect } = sure;
  askSure(null);
  say("");
  return isDirect ? action().catch(explain) : withDrive(action);
};

// Once a day, what is new goes into the backup by itself. Also each time someone comes back here while Google still lets us.
async function saveQuietly() {
  const isDue = backup.isDue() && drive.canConnect();
  if (!isDue && !(backup.isOn() && backup.isDaily() && backup.last() && drive.isConnected())) return;
  if (backup.isWorking() || isBusy || call) return;
  const mine = me;
  const isShown = () => document.body.dataset.page === "backup" && $("backup").dataset.step === "busy";
  try {
    await backup.backUp((text, part) => isShown() && showProgress(text, part), ofCall);
  } catch (error) {
    console.warn("Backup:", error);
    if (me === mine && !drive.canConnect() && document.body.dataset.page === "home") say("Your daily backup stopped, as Google Drive needs your yes again. Open Backup in your account to go on.");
  }
  if (me === mine && isShown()) showStep(drive.canConnect() && backup.isOn() ? "ready" : "start");
}
// For a tab that stays open for days
setInterval(() => backup.isDue() && saveQuietly(), 15 * 60 * 1000);
addEventListener("visibilitychange", () => document.visibilityState === "visible" && backup.isDue() && saveQuietly());
// One that runs by itself goes on next time, so it keeps nobody here.
addEventListener("beforeunload", (event) => isBusy && backup.isWorking() && event.preventDefault());

// "Asha", "Asha and Ravi", "Asha, Ravi and Mina"
const list = (names) => names.join(", ").replace(/, ([^,]*)$/, " and $1");

// ---------- going into a call ----------

async function enter(id, how) {
  say("");
  const mine = await openCall(how === "join" ? $("join-title").textContent.replace(/^Join (.*)\?$/, "$1") : null);
  try {
    const opened = await rooms.enterRoom(id, me.name, how, mine, {
      wait: () => setState("asking"),
      entered,
      knocks: drawKnocks,
      answer: (sdp, number) => mine.accept(sdp, number).catch((error) => { console.error(error); mine.loseAfter(0); }),
      resumed: () => mine.hurry(),
      people(people, main, now) {
        if (breakout !== null && breakout !== now) changeRoom(now);
        breakout = now;
        drawPeople(people, main);
        drawBreakouts();
      },
      breakouts: hearBreakouts,
      code: (code) => $("code").replaceChildren(...code.split(" ").flatMap((part) => {
        const group = document.createElement("span");
        group.textContent = part;
        return [group, " "]; // the space is for copying
      })),
      chat(from, message) {
        if (typeof message?.said === "string") return hearWords(from, message.said.slice(0, 1000));
        stayAwake(); // shows the button with the number of new messages
        chat.receive(from, message);
      },
      draw: (from, message) => hearDrawing(from, message).catch((error) => console.warn(error)),
      reaction: (slot, emoji) => drawReaction(slots[slot].element, emoji),
      layers: (names, sound) => mine.setLayers(names, sound).catch((error) => console.warn(error)),
      out(reason) {
        leave();
        goHome();
        say(reason);
      },
    });
    if (mine.over) return opened.close();
    room = opened;
  } catch (error) {
    if (mine.over) return;
    leave();
    openFirstPage();
    throw error;
  }
}

function entered(id) {
  boardIsOld = true;
  myNotes.start(id);
  sessionStorage.room = id;
  history.replaceState(null, "", `/${id}${location.search}`);
  $("link").textContent = `${location.host}/${id}`;
  if ($("call").dataset.state !== "talking") wait("Waiting for someone to join");
}

function wait(text) {
  setState("waiting");
  setStatus(text);
  showLink(true);
}

function showLink(yes) {
  $("link-bar").hidden = !yes;
  $("open-link").hidden = yes;
}
$("open-link").onclick = () => showLink(true);
$("close-link").onclick = () => showLink(false);

const link = () => location.origin + location.pathname;

whenPressed($("start"), () => enter("", "new"), explain);
whenPressed($("enter"), () => {
  const id = roomInLink();
  // Asking may take long, and the other buttons should work meanwhile.
  enter(id, sessionStorage.room === id ? "back" : "join").catch(explain);
}, explain);

whenPressed($("copy"), async () => {
  await navigator.clipboard.writeText(link());
  icon($("copy"), "check", "Copied");
  $("link").textContent = "Link copied";
  setTimeout(() => {
    icon($("copy"), "copy", "Copy the link");
    $("link").textContent = link().replace(/^https?:\/\//, "");
  }, 2000);
});
$("send").hidden = !navigator.share;
whenPressed($("send"), () => navigator.share({ title: "Alap", text: "Join my video call", url: link() }));

// People who want to join
function drawKnocks(people) {
  if (people.length > $("knocks").childElementCount) sound.play("knock");
  $("knocks").replaceChildren(...people.map(({ id, name }) => {
    const knock = $("knock").content.cloneNode(true).firstElementChild;
    paint(knock.querySelector(".avatar"), name);
    knock.querySelector("strong").textContent = name;
    const [no, yes] = knock.querySelectorAll("button");
    no.setAttribute("aria-label", `Decline ${name}`);
    yes.setAttribute("aria-label", `Allow ${name}`);
    no.onclick = () => room?.send({ type: "allow", id, yes: false });
    yes.onclick = () => room?.send({ type: "allow", id, yes: true });
    return knock;
  }));
  document.title = people.length ? `${people[0].name} wants to join` : TITLE;
}

// ---------- the call page ----------

let clock = null;
let awake = null;
let since = 0;
let lost = 0;
let worked = false;
let lastNames = [];
let lastPeople = [];

// A shared screen gets a window with its own shape, so nothing is cut off and nothing is empty.
function followShape(element) {
  const video = element.querySelector("video");
  video.onresize = () => {
    if (!video.videoHeight) return;
    element.style.setProperty("--shape", video.videoWidth / video.videoHeight);
    element.classList.toggle("upright", video.videoHeight > video.videoWidth); // a phone
  };
}
followShape($("you"));
const painted = ownPicture.isNeeded() ? ownPicture.paint($("mine")) : null;

// The places of the other people. They stay the same during the whole call.
const slots = Array.from({ length: SLOTS }, () => {
  // Not cloneNode: Safari never shows a video that was made inside a template.
  const element = document.importNode($("person").content, true).firstElementChild;
  $("you").after(element);
  followShape(element);
  return { element, stream: new MediaStream(), name: "" };
});

// ---------- who speaks ----------

// Without video you cannot see who speaks, so a ring around their initials shows it. It grows with the voice.
const VOICE = 0.01; // quieter than this is only noise
const BREATH = 600; // the ring stays for the short breaks between words, in ms
let listening = 0;

async function showVoices() {
  const now = performance.now();
  await Promise.all([$("you"), ...slots.map(({ element }) => element)].map(async (element, n) => {
    const { classList, style } = element;
    const canSpeak = () => call && !element.hidden && classList.contains("off") && !classList.contains("muted");
    const loud = canSpeak() ? await call.loudness(n ? n - 1 : undefined).catch(() => 0) : 0;
    if (!canSpeak()) return classList.remove("speaking");
    if (loud > VOICE) {
      element.spoke = now;
      classList.add("speaking");
    } else if (!(now - element.spoke < BREATH)) classList.remove("speaking");
    // Ears hear steps, not numbers: from a whisper to a loud voice
    style.setProperty("--loud", Math.min(1, Math.max(0, 1 + Math.log10(Math.max(loud, 0.001) / 0.3) / 1.5)).toFixed(2));
  }));
}

function listen(on) {
  if (on === Boolean(listening)) return;
  clearInterval(listening);
  listening = on && setInterval(() => (!document.hidden || small) && showVoices(), 150);
  if (!on) for (const element of [$("you"), ...slots.map(({ element }) => element)]) element.classList.remove("speaking");
}

// "asking" until you are let in, "waiting" while you are alone, "connecting", or "talking"
function setState(state) {
  $("call").dataset.state = state;
  listen(state === "talking");
  if (state === "talking") return;
  $("call").classList.remove("still");
  $("call").dataset.others = 0;
  $("call").dataset.view = "one";
  $("you").style.gridArea = "";
  slots.forEach(({ element }) => (element.hidden = true));
  clearInterval(clock);
  since = 0;
  if (state === "waiting") setPerson(me.name, "Your camera", me.photo, true);
  if (state === "asking") setStatus("Asking to join...");
}

// A phone has no room for what is normal, so it shows only the name then.
function setStatus(text) {
  $("status").textContent = text;
  $("status").classList.toggle("normal", /on the call$|in room \d$/i.test(text));
}

// The bar at the bottom shows who is on the big picture.
function setPerson(name, status, photo, isMe = false) {
  $("bar-photo").closest(".bar").classList.toggle("me", isMe);
  if ($("name").textContent !== name) paint($("bar-photo"), name, photo);
  $("name").textContent = name;
  setStatus(status);
}

function drawTime() {
  const seconds = Math.floor((Date.now() - since) / 1000);
  $("clock").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Between you and our server. Without `ms`, the line is broken.
function drawPing(ms, strength) {
  const element = $("ping");
  const text = ms === null ? "No connection" : `Ping ${ms} ms, ${["", "weak", "fair", "good"][strength]} connection`;
  element.hidden = false;
  element.dataset.strength = strength;
  element.title = text;
  element.setAttribute("aria-label", text);
  $("ping-time").textContent = ms === null ? "–" : `${ms} ms`;
}

// What the others just did: someone came or left, or turned their microphone or camera on or off.
function changeOf(people) {
  const before = lastPeople;
  lastPeople = people;
  if (people.length !== before.length) return people.length > before.length ? "joined" : "left";
  for (const now of people) {
    const old = before.find(({ slot, name }) => slot === now.slot && name === now.name);
    if (!old) continue;
    if (old.muted !== now.muted) return now.muted ? "off" : "on";
    if ((old.picture === "off") !== (now.picture === "off")) return now.picture === "off" ? "off" : "on";
  }
}

// The server says who is where, and who is on the big picture.
function drawPeople(people, main) {
  chat.setPeople(people);
  if (!people.length) {
    lastPeople = [];
    const { count } = breakouts;
    if (lastNames.length) {
      sound.play("left");
      stopFloating();
      wait(`${list(lastNames)} left${breakout ? ` Room ${breakout}` : count ? " the main room" : ""}.${count ? "" : " Your link still works."}`);
    } else if (moved) {
      stopFloating();
      wait(count ? `Nobody else is in ${roomName(breakout)} yet` : "Waiting for someone to join");
    }
    moved = false;
    if (count) showLink(false);
    lastNames = [];
    drawRecording();
    showBoard();
    // They may come back soon, such as when your own line broke. An empty call needs no recording.
    alone ??= setTimeout(stopRecording, 60_000);
    return;
  }
  moved = false;
  clearTimeout(alone);
  alone = null;
  const before = lastPeople;
  const change = changeOf(people);
  if (change) sound.play(change);
  lastNames = people.map(({ name }) => name);
  mainSlot = main;
  if (!since) {
    since = Date.now();
    drawTime();
    clock = setInterval(drawTime, 1000);
    onSystemButtons(systemButtons);
    stayAwake();
    showLink(false);
  }
  remember(roomInLink(), lastNames);
  myNotes.meet(lastNames);
  // What came last is what everyone looks at.
  if (stage === "board" && people.some(({ id, picture }) => picture === "screen" && before.find((old) => old.id === id)?.picture !== "screen")) stage = "";
  askForBoard();
  drawCall();
}

// Everyone's place on the page
function drawCall() {
  const people = lastPeople;
  if (!people.length) return;
  const main = mainSlot;
  setState("talking");
  $("call").dataset.others = people.length;
  // From three people on, everyone gets the same size. A shared screen is big, with a strip of people below.
  // The whiteboard is big too, and so is your own screen while you draw on it.
  const shared = people.some(({ slot, picture }) => slot === main && picture === "screen");
  if (stage === "screen" && !shared && !call?.screen) stage = "";
  const iAmBig = stage === "screen" && Boolean(call?.screen);
  const nobodyIsBig = stage === "board" || iAmBig;
  const view = nobodyIsBig ? "strip" : people.length < 2 ? "one" : shared ? "strip" : "grid";
  $("call").dataset.view = view;
  const where = breakout ? `in Room ${breakout}` : "on the call";
  const count = people.length > 1 ? `${people.length + 1} people ${where}` : where[0].toUpperCase() + where.slice(1);
  if (view === "grid" || nobodyIsBig) setPerson(list(lastNames), count);
  tiles = [];
  slots.forEach((slot, number) => {
    const person = people.find((person) => person.slot === number);
    slot.element.hidden = !person;
    const { classList } = slot.element;
    const big = number === main && view !== "grid" && !nobodyIsBig;
    classList.toggle("main", big);
    if (!person) return;
    const off = person.picture === "off" || person.paused;
    if (!off && classList.contains("off") && slot.name === person.name) {
      // Their camera comes back: soft first, then sharp.
      classList.add("starting");
      newPicture(slot.element.querySelector("video")).then(() => setTimeout(() => classList.remove("starting"), 150));
    }
    classList.toggle("off", off);
    classList.toggle("screen", person.picture === "screen");
    classList.toggle("muted", person.muted);
    classList.toggle("turning", person.turning);
    if (big) slot.element.style.gridArea = "";
    else tiles.push(slot.element);
    if (slot.name !== person.name) {
      slot.name = person.name;
      paint(slot.element.querySelector(".avatar"), person.name);
      slot.element.querySelector(".pill").textContent = person.name;
    }
    if (big) setPerson(person.name, call?.saving !== "off" ? "Low data, without video" : person.paused ? "Slow connection, video paused" : person.saving === "text" ? "Reads the call, without sound" : count);
  });
  // With three people, you are a small picture on the others. With more, you have a tile of your own.
  drawRecording();
  drawWords();
  $("you").style.gridArea = "";
  $("you").classList.toggle("main", iAmBig);
  if (iAmBig) $("you").style.gridArea = "";
  else if (view === "strip") tiles.unshift($("you"));
  else if (tiles.length > 2) tiles.push($("you"));
  arrange();
  showBoard();
  fillFloating();
}

// Puts the tiles in rows, with the last row in the middle. Every tile is two columns wide, so a row can
// move by half a tile.
let tiles = [];
const TALL = "(max-aspect-ratio: 4/5)";
function arrange() {
  const { dataset, style } = $("call");
  if (dataset.view === "one") return;
  const count = tiles.length;
  const strip = dataset.view === "strip";
  const wide = strip ? count : (small ?? window).matchMedia(TALL).matches ? (count < 3 ? 1 : 2) : count > 6 ? 4 : Math.ceil(Math.sqrt(count));
  style.setProperty("--columns", strip ? wide : wide * 2);
  style.setProperty("--rows", Math.ceil(count / wide));
  tiles.forEach((tile, n) => {
    const row = Math.floor(n / wide);
    const inRow = Math.min(wide, count - row * wide);
    tile.style.gridArea = strip ? `2 / ${n + 2}` : `${row + 1} / ${(n % wide) * 2 + 1 + wide - inRow} / span 1 / span 2`;
  });
}
matchMedia(TALL).onchange = arrange;

// Phones have a camera on the front and one on the back.
let canFlip = false;
async function findCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  canFlip = matchMedia("(pointer: coarse)").matches && devices.filter(({ kind }) => kind === "videoinput").length > 1;
}

async function openCall(name) {
  const stream = await openCamera();
  myNotes.toggle(false); // of a call from before
  await findCameras().catch((error) => console.warn(error));
  lost = 0;
  worked = false;
  lastNames = [];
  lastPeople = [];
  drawRecording();
  forgetBreakouts();
  const mine = (call = new Call(stream, {
    track(number, track) {
      const { element, stream } = slots[number];
      for (const old of stream.getTracks()) if (old.kind === track.kind) stream.removeTrack(old);
      stream.addTrack(track);
      element.querySelector("video").srcObject = stream;
      feedSounds();
    },
    connected() {
      worked = true;
      if (since) drawCall(); // it said "Reconnecting...", and now how many people there are
    },
    lost() {
      if (!worked && ++lost > 1) { // each try takes long, and it already tried every way
        leave();
        goHome();
        return say("Could not connect. This network may block video calls.");
      }
      setStatus("Reconnecting...");
      stayAwake();
      room?.restart();
    },
    secret: (to, data) => room?.send({ type: "secret", to, data }),
    repair: (offer, number) => room?.send({ type: "repair", offer, number }),
    repairing() {
      if (!since) return; // alone, there is nothing to miss
      setStatus("Reconnecting...");
      stayAwake();
    },
    stuck: () => room?.reconnect(),
    ping: drawPing,
    weak: () => call?.saving !== "text" && note("Your internet is very weak. In the smiley menu, Low data can turn your call into text.", 10_000),
    changed() {
      room?.send({ type: "state", state: mine.state });
      feedSounds();
      drawButtons();
      if (since) drawCall(); // you may share your screen now
    },
  }));
  chat.start((keys, message) => mine.lock.chat(keys, message, (to, data) => {
    if (!room?.send({ type: "chat", to, data })) throw new Error("No line to the server");
  }));
  $("ping").hidden = true;
  setState("connecting");
  setPerson(name ?? me.name, name ? "Connecting..." : "Your camera", name ? null : me.photo, !name);
  showLink(false);
  $("open-link").hidden = true;
  $("ask-text").textContent = `${name ?? "Someone"} will let you in soon.`;
  $("link").textContent = "";
  drawKnocks([]);
  mine.startWithBlur()?.catch((error) => console.warn(error));
  asked = false;
  drawButtons();
  drawWords();
  show("call");
  if (sound.wantsQuiet()) mine.useMicrophone(mine.microphone, true).catch((error) => console.warn(error));
  navigator.wakeLock?.request("screen").then((lock) => (mine.over ? lock.release() : (awake = lock)), () => {});
  return mine;
}

// Stops everything and frees the memory.
function leave() {
  stopRecording(); // first, while everything is still there
  call?.stopAsking?.();
  call?.end();
  room?.close();
  stopWatching?.();
  awake?.release();
  call = room = stopWatching = awake = null;
  $("mine").srcObject = null;
  cover?.remove();
  cover = null;
  for (const { element, stream } of slots) {
    element.querySelector("video").srcObject = null;
    stream.getTracks().forEach((track) => stream.removeTrack(track));
  }
  document.title = TITLE;
  chat.end();
  myNotes.end();
  stage = "";
  boardAnswer = null;
  $("you").classList.remove("main");
  board?.hide();
  board?.clear();
  $("board").hidden = true;
  stopCaptions();
  globalThis.speechSynthesis?.cancel();
  forgetBreakouts();
  clearInterval(clock);
  listen(false);
  since = 0;
  toggleMenu(false);
  stopFloating();
  onSystemButtons({ enterpictureinpicture: null, togglemicrophone: null, togglecamera: null, hangup: null });
  sound.close();
}

$("end").onclick = () => {
  if (!call) return;
  leave();
  sound.play("left");
  delete sessionStorage.room;
  goHome();
  say("Call ended");
};
addEventListener("pagehide", () => leave());

let waits = false; // your video, as your internet is too slow
function drawButtons() {
  if (!call) return;
  const { muted, camera, screen } = call;
  icon($("mic"), muted ? "mic-off" : "mic", muted ? "Unmute" : "Mute", muted);
  icon($("camera"), camera ? "video" : "video-off", camera ? "Turn camera off" : "Turn camera on", !camera);
  navigator.mediaSession?.setMicrophoneActive?.(!muted)?.catch(() => {});
  navigator.mediaSession?.setCameraActive?.(Boolean(camera))?.catch(() => {});
  $("you").classList.toggle("muted", muted);
  $("you").classList.toggle("screen", Boolean(screen));
  $("you").classList.toggle("off", !screen && !camera);
  if (!waits && call.tooSlow && camera && !screen) note("Slow internet. Your video waits, so the others can hear you.", 6000);
  waits = call.tooSlow;
  icon($("quiet"), "wave", "Noise cancellation", call.quiet);
  for (const button of $("levels").querySelectorAll("button")) button.setAttribute("aria-pressed", button.dataset.level === call.blur);
  for (const button of $("savings").querySelectorAll("button")) button.setAttribute("aria-pressed", button.dataset.saving === call.saving);
  $("sharing").hidden = !screen;
  $("share").hidden = Boolean(screen) || !canShare;
  const { picture } = call;
  const mine = $("mine");
  mine.classList.toggle("mirror", !screen && call.facing === "user");
  $("flip").hidden = !canFlip || !camera || Boolean(screen);
  if (mine.srcObject?.getVideoTracks()[0] !== picture) {
    mine.srcObject = picture ? new MediaStream([picture]) : null;
    if (picture && isPhone) picture.onunmute = refreshMine; // the camera may come back later than the page
    painted?.again();
  }
}

whenPressed($("mic"), () => {
  call.muted = !call.muted;
  sound.play(call.muted ? "off" : "on");
});
whenPressed($("camera"), async () => {
  if (call.saving !== "off") {
    call.hadCamera = true;
    await softly(() => save("off"));
  } else if (call.camera) {
    if (!call.screen) keepPicture();
    await call.setCamera(false);
  } else if (call.screen) {
    await call.setCamera(true);
  } else {
    await softly(() => call.setCamera(true));
  }
  sound.play(call?.camera ? "on" : "off");
});
// Your last picture stays, soft, until the camera has a new one.
let cover = null;
function keepPicture() {
  const mine = painted?.picture ?? $("mine");
  const [width, height] = [mine.videoWidth ?? mine.width, mine.videoHeight ?? mine.height];
  if (!width) return;
  cover?.remove();
  cover = Object.assign(document.createElement("canvas"), { className: "cover", width: 240 });
  cover.height = Math.round((240 * height) / width);
  const draw = cover.getContext("2d");
  if ($("mine").classList.contains("mirror")) {
    draw.translate(240, 0);
    draw.scale(-1, 1);
  }
  draw.drawImage(mine, 0, 0, 240, cover.height);
  mine.after(cover); // below your name and the buttons
}

const newPicture = (video) => new Promise((done) => {
  video.requestVideoFrameCallback?.(() => done());
  setTimeout(done, 1500);
});

const nextPaint = () => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(done));
  setTimeout(done, 200); // nothing gets painted while the page is hidden
});

// Safari may draw a new video in a small box, as if the phone was on its side, until something on the page moves.
// So the video gets a new place on the page, and moves a little.
async function settle(video) {
  await newPicture(video);
  if (painted) return; // see own-picture.js
  video.style.display = "none";
  video.getBoundingClientRect(); // now, before anyone sees it
  video.style.display = "";
  if (video.paused && video.srcObject) video.play().catch(() => {});
  video.style.scale = "1.001";
  await nextPaint();
  video.style.scale = "";
  await nextPaint();
}

// The camera of a phone needs a moment, and until then there is nothing, or something old. It answers when it is not
// muted any more, and several new pictures came.
const pictures = (video, count) => new Promise((done) => {
  const timer = setTimeout(() => done(false), 1000);
  const next = () => (count-- ? video.requestVideoFrameCallback(next) : (clearTimeout(timer), done(true)));
  video.requestVideoFrameCallback ? next() : done(true);
});
async function cameraAnswers(isWanted) {
  while (isWanted() && call?.camera) {
    const [track] = $("mine").srcObject?.getVideoTracks() ?? [];
    if (track && !track.muted && (await pictures($("mine"), 3))) return;
    await new Promise((done) => setTimeout(done, 100));
  }
}

// While you are away, your last picture stays, soft, until the camera answers again.
let waking = 0;
function fallAsleep() {
  waking++;
  if (!call?.camera || call.screen || small) return;
  if (!$("you").classList.contains("asleep")) keepPicture();
  $("you").classList.add("asleep");
}
async function wakeUp() {
  const turn = ++waking;
  const isNow = () => turn === waking && !document.hidden;
  await cameraAnswers(isNow);
  if (!isNow()) return;
  $("you").classList.remove("asleep");
  const old = cover;
  setTimeout(() => {
    if ($("you").matches(".asleep, .turning") || cover !== old) return;
    old?.remove();
    cover = null;
  }, 400);
}

async function softly(change) {
  const old = cover;
  $("you").classList.add("turning");
  try {
    await nextPaint(); // cover it first, as the picture is gone when the camera stops
    await change();
    if (call?.camera) await settle($("mine"));
    const latest = Date.now() + 10_000;
    if (isPhone) await cameraAnswers(() => Date.now() < latest);
  } finally {
    $("you").classList.remove("turning");
    setTimeout(() => {
      old?.remove();
      if (cover === old) cover = null;
    }, 400);
  }
}
whenPressed($("flip"), () => {
  keepPicture();
  return softly(() => call.flipCamera());
});
whenPressed($("share"), async () => {
  await call.startSharing();
  if (call?.saving !== "off") {
    call.hadCamera = false;
    await save("off"); // a screen needs a lot
  }
  if (call?.screen && stage === "board") openStage(""); // everyone looks at the screen now
});
whenPressed($("unshare"), () => call.stopSharing());

// ---------- reactions and more ----------

function toggleMenu(open) {
  $("menu").hidden = !open;
  $("more").setAttribute("aria-expanded", open);
  $("code-option").hidden = !since;
  $("float-option").hidden = !canFloat || !since;
  // The browser floats a video only right after a click, so it has to be ready before.
  if (open && since) prepareFloating();
  else if (!opening && !isFloating()) emptyFloating();
}
$("more").onclick = () => toggleMenu($("menu").hidden);
addEventListener("click", ({ target }) => $("menu").hidden || target.closest("#menu, #more") || toggleMenu(false));
addEventListener("keydown", ({ key }) => {
  if (key !== "Escape" || $("menu").hidden) return;
  toggleMenu(false);
  $("more").focus();
});

const REACTIONS = { "👍": "Thumbs up", "❤️": "Heart", "😂": "Laugh", "👏": "Clap", "🎉": "Party", "✋": "Raise hand" };
$("reactions").append(...Object.entries(REACTIONS).map(([emoji, name]) => {
  const button = Object.assign(document.createElement("button"), { className: "circle", textContent: emoji });
  button.setAttribute("aria-label", name);
  button.onclick = () => {
    room?.send({ type: "react", emoji });
    drawReaction($("you"), emoji);
  };
  return button;
}));

// Shows it on the picture of the person for a moment.
function drawReaction(person, emoji) {
  const reaction = Object.assign(document.createElement("span"), { className: "reaction", textContent: emoji });
  person.append(reaction);
  setTimeout(() => reaction.remove(), 2400);
}

whenPressed($("quiet"), async () => {
  const on = !call.quiet;
  sound.setQuiet(on);
  await call.setQuiet(on);
});

// The first time, this loads what finds you in the picture, so it takes a moment. You can still use the other buttons.
for (const button of $("levels").querySelectorAll("button")) {
  button.onclick = async () => {
    const levels = button.closest("#levels");
    levels.classList.add("busy");
    await call.setBlur(button.dataset.level).catch((error) => console.warn(error));
    levels.classList.remove("busy");
  };
}
canBlur().then((yes) => ($("blur-option").hidden = !yes));

// ---------- low data ----------
//
// "Voice" needs about 13 to 25 kbit/s, and "Text" almost nothing: words are written on the device of the person who
// speaks, and only the words go out, locked like a chat message. Their device reads them aloud for you.

for (const button of $("savings").querySelectorAll("button")) {
  whenPressed(button, () => save(button.dataset.saving));
}

async function save(level) {
  await call.setSaving(level);
  if (level === "text") {
    toggleMenu(false);
    chat.toggle(true); // there is time to read here
    globalThis.speechSynthesis?.cancel();
  }
  drawWords();
}

let captionsForWords = false; // they go when nobody needs your words any more
let asked = false; // we looked if captions can start by themselves
const readers = () => lastPeople.filter(({ saving }) => saving === "text");
const mustWrite = () => Boolean(call && since && (call.saving === "text" || readers().length));

// Someone cannot hear you, so your words must become text.
function drawWords() {
  if (!mustWrite()) {
    $("words-needed").hidden = true;
    asked = false;
    if (captionsForWords) stopCaptions();
    captionsForWords = false;
    return;
  }
  if (canCaption && !asked && !captions) {
    asked = true;
    // They need 88 MB the first time, so they start by themselves only when they are here already.
    captionsAreHere().then((yes) => yes && mustWrite() && !captions && writeWords()).catch((error) => console.warn(error));
  }
  const names = list(readers().map(({ name }) => name));
  $("words-needed").hidden = Boolean(captions);
  $("words-text").textContent = !canCaption ? (call.saving === "text" ? "No sound now. Write in the chat." : `${names} cannot hear you. Write in the chat.`)
    : call.saving === "text" ? "No sound now. Write in the chat, or let your voice become text (loads 88 MB once)"
    : `${names} cannot hear you. Send your words as text (loads 88 MB once)`;
  $("write-words").hidden = !canCaption;
}

function writeWords() {
  captionsForWords = true;
  startCaptions();
}
$("write-words").onclick = writeWords;

function sendWords(text) {
  // What our own speakers read aloud is not what you say.
  if (!text || !mustWrite() || globalThis.speechSynthesis?.speaking) return;
  const people = call.saving === "text" ? lastPeople : readers();
  call.lock.chat(people.map(({ key }) => key), { said: text }, (to, data) => {
    if (!room?.send({ type: "chat", to, data })) throw new Error("No line to the server");
  }).then(() => chat.hear("You", text, true)).catch((error) => {
    console.warn(error);
    note("Your last words were not sent.", 4000);
  });
}

function hearWords(from, text) {
  const person = lastPeople.find(({ id }) => id === from);
  if (!person || !text) return;
  showCaption(person.slot, text, true);
  chat.hear(person.name, text);
  if (call.saving === "text" || person.saving !== "text") return; // you hear them yourself, or want no sound
  // Only a voice that is on this device. The others send the words to a company.
  const voice = globalThis.speechSynthesis?.getVoices().filter(({ localService, lang }) => localService && lang.startsWith("en"))
    .sort((a, b) => b.default - a.default)[0];
  if (voice) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(text), { voice, lang: voice.lang }));
}

// ---------- live captions ----------

const canCaption = !isMobile && "AudioWorkletNode" in window; // a phone may not have enough memory
const YOU = SLOTS; // your place, after those of the others
const LINES = 3;
let captions = null;
let lines = new Map(); // place -> { element, said, timer }

function drawCaptions(note = "") {
  $("captions").setAttribute("aria-pressed", Boolean(captions));
  $("captions-note").textContent = note;
  $("captions-note").hidden = !note;
}

// Says something for a moment, at the place of the captions.
let noteTimer = 0;
function note(text, time) {
  clearTimeout(noteTimer);
  drawCaptions(text);
  noteTimer = setTimeout(() => drawCaptions(), time);
}

async function startCaptions() {
  const mine = (captions = new Captions({
    loaded: (percent) => captions === mine && drawCaptions(`Loading captions, only this once: ${percent}%`),
    text: showCaption,
    broken() {
      if (captions !== mine) return;
      stopCaptions();
      drawCaptions("Captions do not work now. Please try again later.");
      setTimeout(() => captions || drawCaptions(), 5000);
    },
  }));
  drawCaptions("Captions are starting...");
  drawWords();
  feedSounds();
  await mine.start().catch((error) => console.warn(error));
  if (captions === mine) drawCaptions();
}

function stopCaptions() {
  captions?.stop();
  captions = null;
  setLanguage("");
  for (const place of [...lines.keys()]) removeCaption(place);
  drawCaptions();
  captionsForWords = false;
  if (call) drawWords();
}

// The captions and the recording both need to hear everyone.
function feedSounds() {
  for (const ear of [captions, recorder]) {
    if (!ear) continue;
    slots.forEach(({ stream }, place) => ear.setTrack(place, stream.getAudioTracks()[0]));
    ear.setTrack(YOU, call?.sound);
  }
}

// One line for each person who speaks. It grows while they do, and goes away a moment after.
function showCaption(place, text, isEnd) {
  const name = place === YOU ? "You" : slots[place].name;
  recorder?.hear(place, place === YOU ? me.name : name, text, isEnd);
  if (place === YOU && isEnd) sendWords(text);
  if (lines.has(place) && lines.get(place).name !== name) removeCaption(place); // someone else is there now
  let line = lines.get(place);
  if (!line) {
    const element = document.createElement("p");
    const [who, words] = [document.createElement("strong"), document.createElement("span")];
    who.textContent = name;
    element.append(who, words);
    lines.set(place, (line = { name, element, words, said: "" }));
    $("subtitles").append(element);
    if (lines.size > LINES) removeCaption(lines.keys().next().value);
  }
  const all = `${line.said} ${text}`.trim();
  line.words.firstElementChild?.remove();
  line.words.append(Object.assign(document.createElement("span"), { textContent: all }));
  if (isEnd) line.said = all.slice(-200).replace(/^\S*\s/, (cut) => (all.length > 200 ? "" : cut));
  const hasMore = isEnd && language && place !== YOU; // you know what you said
  if (hasMore) showTranslation(place, line, text);
  keepCaption(place, line, isEnd && !hasMore ? 4000 : 8000);
}

function keepCaption(place, line, time) {
  clearTimeout(line.timer);
  line.timer = setTimeout(() => removeCaption(place), time);
}

function removeCaption(place) {
  const line = lines.get(place);
  clearTimeout(line?.timer);
  line?.element.remove();
  lines.delete(place);
}

// ---------- captions in another language ----------
//
// Each sentence goes to an AI service when it is finished, but only what the others say. They see who does that.

let language = "";
let badNews = 0; // when we last said that it does not work

async function showTranslation(place, line, text) {
  const to = language;
  const piece = { text: "" };
  line.pieces = [...(line.pieces ?? []).slice(-2), piece]; // they may come back in another order
  try {
    piece.text = await translate(text, to);
  } catch (error) {
    console.warn(error);
    if (language === to && Date.now() - badNews > 30_000) {
      badNews = Date.now();
      drawCaptions("Translation does not work now. The captions go on in English.");
      setTimeout(() => captions && drawCaptions(), 5000);
    }
  }
  if (!piece.text || language !== to || lines.get(place) !== line) return;
  if (!line.other) {
    line.other = Object.assign(document.createElement("span"), { lang: to, dir: "auto", className: "translated" });
    line.element.classList.add("two");
    line.element.append(line.other);
  }
  const words = line.pieces.map(({ text }) => text).filter(Boolean).join(" ");
  line.other.replaceChildren(Object.assign(document.createElement("span"), { textContent: words }));
  keepCaption(place, line, 8000); // time to read it
}

function setLanguage(next) {
  if (next !== language) for (const place of [...lines.keys()]) removeCaption(place);
  language = next;
  if (call && call.translating !== Boolean(next)) {
    call.translating = Boolean(next);
    call.on.changed(); // the others know it before the first words go out
  }
  drawTranslating();
  drawLanguages();
}

// Everyone sees who translates, all the time.
function drawTranslating() {
  const names = lastPeople.filter(({ translating }) => translating).map(({ name }) => name);
  if (language) names.unshift("You");
  $("translating").hidden = !names.length;
  const text = names.length ? `${list(names)} ${names.length > 1 || language ? "translate" : "translates"} with AI` : "";
  if ($("translating-by").textContent !== text) $("translating-by").textContent = text;
}

// The focus stays on the list, and `atLanguage` is the line that Enter would choose.
let atLanguage = 0;
const choices = [["", "Off", "Off"], ...LANGUAGES];

$("languages").append(...choices.map(([code, name, english], n) => {
  const line = Object.assign(document.createElement("li"), { id: `language-${n}`, role: "option", textContent: name, ariaLabel: english });
  if (code) line.lang = code;
  line.onclick = () => chooseLanguage(n);
  return line;
}));

function drawLanguages() {
  $("translate").setAttribute("aria-pressed", Boolean(language));
  [...$("languages").children].forEach((line, n) => {
    line.ariaSelected = String(choices[n][0] === language);
    line.classList.toggle("active", n === atLanguage);
  });
  $("languages").setAttribute("aria-activedescendant", `language-${atLanguage}`);
}

function chooseLanguage(n) {
  atLanguage = n;
  const [code] = choices[n];
  if (code) {
    captionsForRecording = captionsForWords = false; // now it is your own choice
    if (!captions) startCaptions();
  }
  setLanguage(code);
}

$("languages").onkeydown = (event) => {
  const steps = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 2, ArrowUp: -2, Home: -99, End: 99 }; // there are two in a row
  if (event.key === "Enter" || event.key === " ") chooseLanguage(atLanguage);
  else if (steps[event.key]) {
    atLanguage = Math.max(0, Math.min(choices.length - 1, atLanguage + steps[event.key]));
    drawLanguages();
  } else return;
  event.preventDefault();
};
$("translate").onclick = () => {
  const open = $("translate-box").hidden;
  $("translate-box").hidden = !open;
  $("translate").setAttribute("aria-expanded", open);
  if (!open) return;
  atLanguage = choices.findIndex(([code]) => code === language);
  drawLanguages();
  $("languages").focus({ preventScroll: true });
  $("translate-box").scrollIntoView({ block: "nearest" });
};
if (canCaption) can("translations").then((yes) => ($("translate-option").hidden = !yes));

$("captions").onclick = () => {
  captionsForRecording = captionsForWords = false; // now it is your own choice
  if (captions) stopCaptions();
  else startCaptions();
};
$("captions-option").hidden = !canCaption;

// ---------- the whiteboard, and drawing on a shared screen ----------
//
// Drawing is for computers and tablets. A phone sees it, and can move around on the whiteboard.
// board.js loads when someone draws for the first time. A new person asks one of the others what is on the board.

let stage = ""; // "board" while you look at the whiteboard, "screen" while you draw on a shared screen
let loadingBoard = null;
let boardIsOld = false; // we just came, or came back
let boardAnswer = null; // who should tell us what is on the board
const notes = Object.assign(document.createElement("div"), { className: "notes" }); // lies on a shared screen
const markOf = (publicKey) => publicKey.slice(4, 20); // whose screen it is, the same for everyone

function loadBoard() {
  loadingBoard ??= import("./board.js").then((loaded) => {
    loaded.start(sendDrawing, showBoard, onlyWatches);
    return (board = loaded);
  });
  loadingBoard.catch(() => (loadingBoard = null));
  return loadingBoard;
}

function sendDrawing(message, to) {
  const at = breakout; // it is not for the people in another room
  call?.lock.draw(message, (data) => at === breakout && room?.send({ type: "draw", to, data }));
}

function askForBoard() {
  if (boardIsOld) {
    boardIsOld = false;
    boardAnswer = 0;
    if (board && !board.isEmpty()) board.sendAll(); // what we drew while our line was broken
  }
  if (boardAnswer === null || lastPeople.some(({ id }) => id === boardAnswer)) return;
  boardAnswer = lastPeople[0].id;
  sendDrawing({ ask: true }, boardAnswer);
}

async function hearDrawing(from, message) {
  const mine = call;
  if (message.ask) {
    board?.sendAll(from);
    return sendDrawing({ answer: true, open: stage === "board" }, from);
  }
  if (message.answer) boardAnswer = null;
  if (message.open) await openStage("board");
  if (!message.e && !message.p && !message.c && !message.g) return;
  const loaded = await loadBoard();
  if (call !== mine) return;
  loaded.receive(from, lastPeople.find(({ id }) => id === from)?.name ?? "", message);
}

async function openStage(next) {
  const mine = call;
  if (next) await loadBoard();
  if (!call || call !== mine) return;
  stage = next;
  drawCall();
}

// Puts the drawing where it belongs: the whiteboard, or the screen that someone shares.
function showBoard() {
  const sharing = lastPeople.filter(({ picture }) => picture === "screen");
  const big = sharing.find(({ slot }) => slot === mainSlot);
  const myMark = call?.screen ? markOf(call.lock.publicKey) : null;
  $("board").hidden = !since || stage !== "board";
  $("call").classList.toggle("drawing", Boolean(since && stage));
  $("draw").hidden = onlyWatches || !since || Boolean(stage) || !(big || myMark);
  for (const name of ["open-board", "menu-board"]) $(name).setAttribute("aria-pressed", stage === "board");
  $("board-option").hidden = onlyWatches && stage !== "board" && !board?.hasBoard(); // nothing to see yet
  if (!board) return;
  board.keepScreens([...sharing.map(({ key }) => markOf(key)), ...(myMark ? [myMark] : [])]);
  if (!since) return board.hide();
  if (stage === "board") return board.show($("board"), "", !small);
  const mark = myMark ?? (big && markOf(big.key));
  if (!mark || !(stage === "screen" || board.hasNotes(mark))) {
    board.hide();
    return notes.remove();
  }
  const tile = myMark ? $("you") : slots[big.slot].element;
  if (notes.parentElement !== tile) tile.append(notes);
  board.show(notes, mark, stage === "screen" && !small);
}

$("menu-notes").onclick = () => { toggleMenu(false); myNotes.toggle(true); };

for (const name of ["open-board", "menu-board"]) {
  whenPressed($(name), async () => {
    toggleMenu(false);
    if (stage === "board") return openStage("");
    await openStage("board");
    if (!onlyWatches) sendDrawing({ open: true }); // the others see it too
  });
}
$("call").classList.toggle("looking", onlyWatches);
whenPressed($("draw"), () => openStage("screen"));
$("board-close").onclick = () => openStage("");

// ---------- breakout rooms ----------
//
// The host opens them, and everyone chooses one. The server passes on only what comes from your own room, and there
// is a new key for the people in it, so nobody can listen to another room. Each room has its own whiteboard.

const MOST_ROOMS = 4;
let breakout = null; // where you are: 0 is the main room
let breakouts = { count: 0, closing: false, host: false, people: [] };
let moved = false; // you are in another room, and nobody has said yet who is there
let wanted = 2; // rooms to open
let backAt = 0; // when everyone comes back
let backClock = null;
const boards = new Map(); // the whiteboards of the rooms you were in

const roomName = (n) => (n ? `Room ${n}` : "the main room");

function forgetBreakouts() {
  breakout = null;
  breakouts = { count: 0, closing: false, host: false, people: [] };
  moved = false;
  wanted = 2;
  boards.clear();
  clearInterval(backClock);
  toggleBreakouts(false);
  drawBreakouts();
}

function hearBreakouts(message) {
  const before = breakouts;
  breakouts = message;
  if (!message.count) for (const n of boards.keys()) if (n) boards.delete(n);
  clearInterval(backClock);
  if (message.closing) {
    if (!before.closing) {
      backAt = Date.now() + 10_000;
      sound.play("knock");
    }
    backClock = setInterval(drawBack, 250);
  }
  if (message.count && !before.count) {
    toggleBreakouts(true); // so everyone sees that they can choose
    if (!message.host) sound.play("knock");
  } else if (!message.count && before.count) toggleBreakouts(false);
  chat.setRoom(message.count ? roomName(breakout) : "", false);
  stayAwake();
  drawBreakouts();
}

// Called before we hear who is in the new room.
function changeRoom(next) {
  const old = breakout;
  breakout = next;
  moved = true;
  if (call.screen) call.stopSharing(); // it was for the people in the old room
  if (recorder) recorder.info.names = [...new Set([...recorder.info.names, ...lastNames])];
  for (const place of [...lines.keys()]) removeCaption(place);
  lastPeople = [];
  lastNames = [];
  stage = "";
  if (board) {
    const mine = board.putAway();
    if (!old || breakouts.count) boards.set(old, mine);
    if (boards.has(next)) board.bringBack(boards.get(next));
    boards.delete(next);
  }
  boardAnswer = null;
  boardIsOld = true; // ask what is on the board there
  chat.setRoom(breakouts.count ? roomName(next) : "", true);
  toggleBreakouts(false);
}

function drawBack() {
  const left = Math.max(0, Math.ceil((backAt - Date.now()) / 1000));
  const text = breakouts.closing ? `Back in ${left} s` : breakout ? `Room ${breakout}` : "Main room";
  if ($("place-name").textContent !== text) $("place-name").textContent = text;
  if (breakouts.closing) stayAwake();
}

function drawBreakouts() {
  const { count, closing, host, people } = breakouts;
  const open = count > 0;
  $("call").classList.toggle("split", open);
  $("place").hidden = !open;
  drawBack();
  $("rooms-option").hidden = !open && !(host && lastPeople.length);
  if (!open && !(host && lastPeople.length)) toggleBreakouts(false);
  $("rooms-text").textContent = closing ? "Everyone comes back to the main room in a moment."
    : open ? "Choose a room. You hear and see only the people in it."
    : "Split the call into small groups. Everyone chooses a room, and you can bring them back.";
  $("rooms-setup").hidden = open;
  $("rooms-count").textContent = wanted === 1 ? "1 room" : `${wanted} rooms`;
  $("rooms-less").disabled = wanted <= 1;
  $("rooms-more").disabled = wanted >= MOST_ROOMS;
  $("rooms-end").hidden = !open || !host || closing;
  const hadFocus = document.activeElement?.dataset?.breakout;
  $("rooms-list").replaceChildren(...(open ? Array.from({ length: count + 1 }, (_, n) => {
    const row = $("breakout").content.cloneNode(true).firstElementChild;
    const names = people.filter((person) => person.breakout === n).map(({ name, you }) => (you ? "You" : name));
    row.querySelector("strong").textContent = n ? `Room ${n}` : "Main room";
    row.querySelector(".quiet").textContent = names.length ? names.join(", ") : "Nobody";
    row.classList.toggle("here", n === breakout);
    const go = row.querySelector("button");
    go.dataset.breakout = n;
    go.disabled = n === breakout;
    go.setAttribute("aria-label", n === breakout ? `You are in ${roomName(n)}` : `Go to ${roomName(n)}`);
    go.querySelector("use").setAttribute("href", n === breakout ? "#i-check" : "#i-arrow");
    go.onclick = () => room?.send({ type: "go", breakout: n });
    return row;
  }) : []));
  if (hadFocus) $("rooms-list").querySelector(`[data-breakout="${hadFocus}"]`)?.focus();
}

function toggleBreakouts(open) {
  $("rooms").hidden = !open;
  $("open-rooms").setAttribute("aria-expanded", open);
}
$("open-rooms").onclick = () => toggleBreakouts($("rooms").hidden);
$("menu-rooms").onclick = () => { toggleMenu(false); toggleBreakouts(true); };
$("close-rooms").onclick = () => toggleBreakouts(false);
$("rooms-less").onclick = () => { wanted--; drawBreakouts(); };
$("rooms-more").onclick = () => { wanted++; drawBreakouts(); };
$("rooms-open").onclick = () => room?.send({ type: "breakouts", count: wanted });
$("rooms-close").onclick = () => room?.send({ type: "breakouts", count: 0 });

// ---------- recording ----------
//
// The video and the transcript stay in this browser, locked with a key of your account.

let recorder = null;
let captionsForRecording = false; // the transcript needs them, so they go when the recording ends
let alone = null;

function peopleNow() {
  const others = lastPeople.map(({ slot, name, picture, paused }) => {
    const { element, stream } = slots[slot];
    const onStage = picture === "screen" && stage !== "board";
    const video = picture === "off" || paused || !stream.getVideoTracks().length ? null : element.querySelector("video");
    return { name, video, isScreen: onStage, notes: notes.parentElement === element ? board?.picture() : null };
  });
  const drawn = stage === "board" && board?.picture();
  if (drawn) others.unshift({ name: "Whiteboard", video: drawn, isScreen: true });
  return [...others, { name: me?.name ?? "", video: call?.picture ? $("mine") : null, isScreen: Boolean(call?.screen) && !drawn, notes: notes.parentElement === $("you") ? board?.picture() : null }];
}

function startRecording() {
  if (recorder || !since || !mayRecord) return;
  call.recording = true;
  call.on.changed(); // the others know it before it starts
  navigator.storage?.persist?.().catch(() => {}); // asks the browser not to delete them by itself
  try {
    recorder = new Recorder({
      room: roomInLink(),
      names: lastNames,
      people: peopleNow,
      broken() {
        stopRecording();
        drawCaptions("The recording stopped. This device may be full.");
        setTimeout(drawCaptions, 6000);
      },
    });
  } catch (error) {
    call.recording = false;
    call.on.changed();
    throw error;
  }
  if (canCaption && !captions) {
    captionsForRecording = true;
    startCaptions();
  }
  feedSounds();
  drawRecording();
}

function stopRecording() {
  clearTimeout(alone);
  alone = null;
  if (!recorder) return;
  const old = recorder;
  recorder = null;
  old.info.names = [...new Set([...old.info.names, ...lastNames])];
  old.stop().then(loadRecordings).catch((error) => console.warn(error));
  if (captionsForRecording && !mustWrite()) stopCaptions();
  captionsForRecording = false;
  if (call) {
    call.recording = false;
    call.on.changed();
  }
  drawRecording();
}

// Everyone sees who records, all the time.
function drawRecording() {
  drawTranslating();
  const names = lastPeople.filter(({ recording }) => recording).map(({ name }) => name);
  if (recorder) names.unshift("You");
  $("recording").hidden = !names.length;
  const text = names.length ? `${list(names)} ${names.length > 1 || recorder ? "are" : "is"} recording` : "";
  if ($("recording-by").textContent !== text) {
    $("recording-by").textContent = $("recording").title = text;
    if (text) sayWhoRecords();
  }
  $("stop-recording").hidden = !recorder;
  $("record").setAttribute("aria-pressed", Boolean(recorder));
}

// The whole sentence for a moment, and then only "REC", as it would cover a lot of a phone.
let shorter = 0;
function sayWhoRecords() {
  $("recording").classList.remove("short");
  clearTimeout(shorter);
  shorter = setTimeout(() => $("recording").classList.add("short"), 6000);
  stayAwake();
}
$("recording").onclick = sayWhoRecords;
$("stop-recording").onclick = stopRecording;
whenPressed($("record"), () => (recorder ? stopRecording() : startRecording()));

function drawSounds() {
  const on = sound.wantsSounds();
  $("sounds").setAttribute("aria-pressed", on);
}
$("sounds").onclick = () => {
  sound.setSounds(!sound.wantsSounds());
  drawSounds();
  sound.play("on");
};
drawSounds();

// ---------- picture in picture ----------
//
// A small window over all other apps, as in Google Meet. It opens by itself when you go to another tab.
// The call itself moves into it with its buttons, so nothing is shown twice. Safari can float only one video,
// with the person who is on the big picture or speaks. Phones and tablets do not have it.

let mainSlot = null;
let opening = false;
let openedItself = false;
const floating = $("floating");
const hasWindows = "documentPictureInPicture" in window;
// Browsers on phones and tablets cannot share the screen. Some have the function anyway, but it always fails.
const canShare = !isMobile && Boolean(navigator.mediaDevices?.getDisplayMedia);
const canFloat = !isMobile && (hasWindows || document.pictureInPictureEnabled);
const isFloating = () => Boolean(small) || document.pictureInPictureElement === floating;

async function startFloating() {
  if (!canFloat || opening || isFloating() || !since) return;
  opening = true;
  try {
    if (hasWindows) await moveCallOut().catch((error) => (console.warn(error), floatVideo()));
    else await floatVideo();
    toggleMenu(false);
  } finally {
    opening = false;
  }
  if (!since) stopFloating(); // the call ended meanwhile
}

function stopFloating() {
  openedItself = false;
  if (small) {
    const old = small;
    moveCallBack();
    old.close();
  }
  if (document.pictureInPictureElement === floating) document.exitPictureInPicture().catch(() => {});
  emptyFloating();
}

async function moveCallOut() {
  const opened = await documentPictureInPicture.requestWindow({ width: 400, height: 300 });
  const page = opened.document;
  page.title = "Alap";
  page.documentElement.lang = "en";
  page.documentElement.dataset.theme = document.documentElement.dataset.theme;
  page.body.dataset.page = "call";
  page.body.className = "small-window";
  // Our styles go in directly, so it looks right at once. The font comes from another site, so it needs a link.
  for (const { href, ownerNode } of document.styleSheets) {
    const isOurs = href?.startsWith(location.origin);
    const part = page.createElement(isOurs ? "style" : "link");
    if (isOurs) part.textContent = [...ownerNode.sheet.cssRules].map((rule) => rule.cssText).join("\n");
    else Object.assign(part, { rel: "stylesheet", href });
    page.head.append(part);
  }
  page.body.append($("icons").cloneNode(true), $("call"));
  small = opened;
  toggleMenu(false);
  afterMove();
  opened.addEventListener("pagehide", moveCallBack);
  opened.addEventListener("resize", arrange);
}

function moveCallBack() {
  if (!small) return;
  $("away").before($("call"));
  small = null;
  openedItself = false;
  afterMove();
}

// Videos stop when they move to another window.
function afterMove() {
  document.body.classList.toggle("away", Boolean(small));
  for (const video of $("call").querySelectorAll("video")) if (video.srcObject) video.play().catch(() => {});
  arrange();
  showBoard();
  board?.moved();
  drawFloating();
}
$("return").onclick = stopFloating;

async function floatVideo() {
  prepareFloating();
  try {
    if (!floating.readyState) {
      await new Promise((done) => {
        floating.onloadedmetadata = done;
        setTimeout(done, 2000);
      });
    }
    await floating.requestPictureInPicture();
  } catch (error) {
    emptyFloating();
    throw error;
  }
}

function prepareFloating() {
  if (hasWindows || !canFloat || floating.srcObject) return;
  floating.srcObject = new MediaStream();
  fillFloating();
}

function emptyFloating() {
  floating.srcObject = null;
  card?.stop();
  card = null;
}

// The person on the big picture, or a card with their initials when there is no video.
let card = null;
function mainPicture() {
  const person = lastPeople.find(({ slot }) => slot === mainSlot);
  const [video] = slots[mainSlot]?.stream.getVideoTracks() ?? [];
  const needsCard = !video || !person || person.picture === "off" || person.paused;
  if (!needsCard || card?.name !== person?.name) {
    card?.stop();
    card = needsCard ? makeCard(person?.name ?? "") : null;
  }
  return card?.track ?? video;
}

function fillFloating() {
  if (!floating.srcObject) return;
  const track = mainPicture();
  if (floating.srcObject.getVideoTracks()[0] === track) return;
  floating.srcObject = new MediaStream([track]);
  floating.play().catch(() => {});
}

function makeCard(name) {
  const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 240 });
  const pen = canvas.getContext("2d");
  const [track] = canvas.captureStream(2).getTracks();
  const draw = () => {
    pen.fillStyle = "#edf1f2";
    pen.fillRect(0, 0, 320, 240);
    pen.fillStyle = "#f05a00";
    pen.beginPath();
    pen.arc(160, 120, 56, 0, 2 * Math.PI);
    pen.fill();
    pen.fillStyle = "#fff";
    pen.font = '500 44px "DM Sans", system-ui, sans-serif';
    pen.textAlign = "center";
    pen.textBaseline = "middle";
    pen.fillText(initials(name), 160, 123);
  };
  draw();
  const again = setInterval(draw, 500); // a still picture sends nothing
  return { name, track, stop: () => (clearInterval(again), track.stop()) };
}

const drawFloating = () => $("float").setAttribute("aria-pressed", isFloating());
floating.onenterpictureinpicture = drawFloating;
floating.onleavepictureinpicture = () => {
  emptyFloating();
  openedItself = false;
  drawFloating();
};
whenPressed($("float"), () => (isFloating() ? stopFloating() : startFloating()));

// Browsers that know these open the window when you leave the tab, and put the buttons on a floating video.
function onSystemButtons(actions) {
  for (const [name, action] of Object.entries(actions)) {
    try {
      navigator.mediaSession?.setActionHandler(name, action);
    } catch {
      // this browser does not have it
    }
  }
}
const systemButtons = {
  enterpictureinpicture: () => startFloating().then(() => (openedItself = isFloating()), (error) => console.warn(error)),
  togglemicrophone: () => $("mic").click(),
  togglecamera: () => $("camera").click(),
  hangup: () => $("end").click(),
};
let settling = 0;
// A phone stops the camera while you are away. When it is back, your picture starts anew, in the right size.
function refreshMine() {
  const mine = $("mine");
  const [track] = mine.srcObject?.getVideoTracks() ?? [];
  if (document.hidden || small || !track) return;
  mine.srcObject = new MediaStream([track]);
  if (painted) return painted.again();
  mine.play().catch(() => {});
  // The camera may turn its picture a moment after the first one comes.
  clearInterval(settling);
  let left = 5;
  settle(mine);
  settling = setInterval(() => {
    if (!left-- || document.hidden || small || !mine.srcObject) return clearInterval(settling);
    settle(mine);
  }, 800);
}
const isPhone = matchMedia("(pointer: coarse)").matches;
if (isPhone) $("mine").addEventListener("resize", () => settle($("mine"))); // also when you turn the phone
addEventListener("pageshow", ({ persisted }) => {
  if (!isPhone || !persisted) return;
  refreshMine();
  wakeUp();
});
document.addEventListener("visibilitychange", () => {
  if (isPhone && document.hidden) fallAsleep();
  else if (isPhone) {
    refreshMine();
    wakeUp();
  }
  if (!document.hidden && openedItself) stopFloating();
});

// The buttons fade away when nothing moves.
let idle = 0;
function stayAwake() {
  $("call").classList.remove("still");
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (!$("menu").hidden) return;
    const notice = [...document.querySelectorAll("#recording, #translating, #words-needed")].filter(({ hidden }) => !hidden);
    const up = Math.min(...notice.map(({ offsetTop }) => offsetTop)) - ($("time").parentElement.offsetTop);
    $("time").parentElement.style.setProperty("--up", `${notice.length ? -Math.max(up, 0) : 0}px`);
    $("call").classList.add("still");
  }, 3500);
}
for (const event of ["pointermove", "pointerdown", "keydown"]) $("call").addEventListener(event, stayAwake);
addEventListener("resize", () => since && stayAwake()); // what stays may have another place now
// A browser may not start sound by itself. Then the next tap does it.
function playAll() {
  for (const { element } of slots) {
    const video = element.querySelector("video");
    if (video.srcObject && video.paused) video.play().catch(() => {});
  }
}
$("call").addEventListener("click", playAll);

// ---------- start ----------

account.onUser((user) => {
  me = user;
  $("me").hidden = !me;
  if (call) leave(); // someone else is here now
  lockRecordings();
  if (!me) {
    leave();
    $("features").hidden = Boolean(roomInLink()); // someone who was invited only wants to join
    can("summaries").then((yes) => ($("show-ai").hidden = $("show-summary").hidden = !yes));
    $("login-text").textContent = roomInLink()
      ? "You are invited to a video call. Log in to join."
      : "Start a call, send the link, and talk. Nothing to install.";
    return show("login");
  }
  for (const id of ["me", "account-photo"]) paint($(id), me.name, me.photo);
  paint($("my-photo"), me.name);
  $("account-name").textContent = me.name;
  $("account-email").textContent = me.email;
  say("");
  openFirstPage();
  unlockRecordings();
}).catch((error) => {
  show("login");
  explain(error);
});
