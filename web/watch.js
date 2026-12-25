// The page where you watch a recorded call and read what everyone said.

import * as recordings from "./recordings.js";
import * as summaries from "./summary.js";

const $ = (id) => document.getElementById(id);
const video = $("recorded");
let now = null; // the recording on the page
let url = "";
let leave = () => {};

export const time = (seconds) => {
  const all = Math.floor(seconds);
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, String(all % 60).padStart(2, "0")];
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

// `from` is a line of the transcript to start at. `gone(wasDeleted)` is called when you leave the page.
export async function open(recording, title, day, from, gone) {
  close();
  const mine = (now = recording);
  leave = gone;
  $("watch-title").textContent = title;
  $("watch-day").textContent = day;
  $("watch-note").textContent = "Opening the recording...";
  $("transcript").replaceChildren(...recording.lines.map((line) => {
    const row = document.createElement("li");
    const button = Object.assign(document.createElement("a"), { href: "#", textContent: time(line.at) });
    button.setAttribute("aria-label", `Play from ${time(line.at)}`);
    button.onclick = (event) => {
      event.preventDefault();
      video.currentTime = line.at;
      video.play().catch(() => {});
    };
    const who = Object.assign(document.createElement("strong"), { textContent: line.name });
    row.append(button, who, Object.assign(document.createElement("p"), { textContent: line.text }));
    row.classList.toggle("found", line === from);
    return row;
  }));
  $("no-transcript").hidden = recording.lines.length > 0;
  $("save-transcript").hidden = !recording.lines.length;
  drawSummary();
  $("transcript").querySelector(".found")?.scrollIntoView({ block: "center" });
  askToDelete(false);
  drawTime(from?.at ?? 0);
  if (recording.noVideo) return void ($("watch-note").textContent = "The video is not on this device. You can bring it back under Backup, if it was saved there.");
  try {
    const whole = await recordings.video(recording);
    if (now !== mine) return;
    url = URL.createObjectURL(whole);
    video.src = url;
    await ready();
    if (now !== mine) return;
    video.currentTime = from?.at ?? 0;
    $("watch-note").textContent = "";
    for (const button of [$("play"), $("seek"), $("save-video")]) button.disabled = false;
  } catch (error) {
    if (now !== mine) return;
    console.warn(error);
    $("watch-note").textContent = "This recording cannot be opened.";
  }
}

// A recording does not say how long it is, and then the browser cannot jump in it. Going to the end once tells it.
async function ready() {
  const wait = (name) => new Promise((done, fail) => {
    video.addEventListener(name, done, { once: true });
    video.addEventListener("error", () => fail(video.error), { once: true });
    setTimeout(done, 8000);
  });
  if (video.readyState < 1) await wait("loadedmetadata");
  if (Number.isFinite(video.duration)) return;
  const known = wait("durationchange");
  video.currentTime = Number.MAX_SAFE_INTEGER;
  await known;
}

// Takes the open video out of memory.
export function close() {
  now = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
  URL.revokeObjectURL(url);
  url = "";
  $("transcript").replaceChildren();
  $("summary-text").replaceChildren();
  for (const button of [$("play"), $("seek"), $("save-video")]) button.disabled = true;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

// ---------- playing ----------

const long = () => (Number.isFinite(video.duration) && video.duration) || now?.seconds || 0;

function drawTime(at = video.currentTime) {
  $("seek").max = long();
  $("seek").value = at;
  $("seek").setAttribute("aria-valuetext", time(at));
  $("seek").style.setProperty("--done", `${long() ? (at / long()) * 100 : 0}%`);
  $("at").textContent = `${time(at)} / ${time(long())}`;
  const rows = $("transcript").children;
  const last = now?.lines.findLastIndex((line) => line.at <= at + 0.1) ?? -1;
  for (let n = 0; n < rows.length; n++) rows[n].classList.toggle("now", n === last && !video.paused);
}
function drawPlay() {
  const name = video.paused ? "Play" : "Pause";
  $("play").querySelector("use").setAttribute("href", video.paused ? "#i-play" : "#i-pause");
  $("play").setAttribute("aria-label", name);
  $("play").title = name;
  if (now) drawTime();
}
const toggle = () => (video.paused ? video.play().catch(() => {}) : video.pause());
video.onplay = video.onpause = drawPlay;
video.ontimeupdate = video.ondurationchange = () => now && $("play").disabled === false && drawTime();
video.onclick = () => $("play").disabled || toggle();
$("play").onclick = toggle;
$("seek").oninput = () => (video.currentTime = Number($("seek").value));
$("whole").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $("player").requestFullscreen());
$("whole").hidden = !document.fullscreenEnabled;

// ---------- the summary ----------

const making = new Set(); // ids of recordings, as you may leave the page while the AI writes
const add = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

function parts({ summary, points, decisions, todos }) {
  const lists = { "To do": todos.map(({ who, what }) => (who ? `${who}: ${what}` : what)), Decisions: decisions, "Talked about": points };
  return [["", [summary]], ...Object.entries(lists).filter(([, lines]) => lines.length)];
}

async function drawSummary(problem = "") {
  const mine = now;
  const can = await summaries.available();
  if (now !== mine || !mine) return;
  const { summary, lines, id } = mine;
  const busy = making.has(id);
  $("summary").hidden = !lines.length || (!can && !summary);
  $("make-summary").hidden = !can;
  $("make-summary").disabled = busy;
  $("make-summary").classList.toggle("busy", busy);
  const name = summary ? "Make a new summary" : "Make a summary";
  $("make-summary").setAttribute("aria-label", name);
  $("make-summary").title = name;
  $("copy-summary").hidden = !summary;
  $("summary-note").textContent = busy ? "Writing the summary..." : problem || (summary
    ? "Written by AI, so it can be wrong."
    : "AI by NVIDIA reads the transcript and may keep it for 30 days. The names of the people are left out, but not other private things they said.");
  $("summary-text").replaceChildren(...(summary ? parts(summary).flatMap(([title, lines]) => {
    if (!title) return [add("p", lines[0])];
    const all = document.createElement("ul");
    all.append(...lines.map((line) => add("li", line)));
    return [add("h3", title), all];
  }) : []));
}

$("make-summary").onclick = async () => {
  const mine = now;
  if (making.has(mine.id)) return;
  making.add(mine.id);
  drawSummary();
  let problem = "";
  try {
    const summary = await summaries.make(mine);
    await recordings.saveSummary(mine.id, summary);
    mine.summary = summary;
  } catch (error) {
    console.warn(error);
    problem = error.say ?? "The summary did not work. Please try again.";
  }
  making.delete(mine.id);
  if (now === mine) drawSummary(problem);
};
$("copy-summary").onclick = async () => {
  const text = parts(now.summary).map(([title, lines]) => (title ? `${title}\n${lines.map((line) => `- ${line}`).join("\n")}` : lines[0])).join("\n\n");
  await navigator.clipboard.writeText(text);
  $("copy-summary").querySelector("use").setAttribute("href", "#i-check");
  setTimeout(() => $("copy-summary").querySelector("use").setAttribute("href", "#i-copy"), 2000);
};

// ---------- keeping a copy, and deleting ----------

const fileName = () => `Alap ${new Date(now.at).toLocaleString("sv").slice(0, 16).replace(":", ".")}`;

function save(blobUrl, name) {
  Object.assign(document.createElement("a"), { href: blobUrl, download: name }).click();
}
$("save-video").onclick = () => save(url, `${fileName()}.${now.type.includes("mp4") ? "mp4" : "webm"}`);
$("save-transcript").onclick = () => {
  const text = now.lines.map((line) => `[${time(line.at)}] ${line.name}: ${line.text}`).join("\n");
  const file = URL.createObjectURL(new Blob([text, "\n"], { type: "text/plain" }));
  save(file, `${fileName()}.txt`);
  setTimeout(() => URL.revokeObjectURL(file), 10_000);
};

// The first click only asks.
function askToDelete(asking) {
  $("delete-ask").hidden = !asking;
  $("delete").hidden = asking;
}
$("delete").onclick = () => { askToDelete(true); $("keep").focus(); };
$("keep").onclick = () => { askToDelete(false); $("delete").focus(); };
$("delete-now").onclick = async () => {
  const { id } = now;
  await recordings.remove(id).catch((error) => console.warn(error));
  leave(true);
};
$("back").onclick = () => leave(false);
