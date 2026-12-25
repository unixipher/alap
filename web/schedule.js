// Plans a call for later. Our server makes the link and saves nothing, and the event goes into the calendar you choose.
//
// Google and Outlook open a new event with everything filled in. All other calendars, such as Apple's, read a file.

import { token } from "./login.js";
import * as picker from "./picker.js";

const $ = (id) => document.getElementById(id);
const LENGTHS = [
  ["Minutes", [[15, "15", "15 minutes"], [30, "30", "30 minutes"], [45, "45", "45 minutes"]]],
  ["Hours", [[60, "1", "1 hour"], [90, "1.5", "1.5 hours"], [120, "2", "2 hours"]]],
];

let link = null;
let day = new Date(); // at midnight
let minutes = 0; // since midnight
let length = 30;
let opened = 0; // a slow answer must not give its link to the next call

// 20270131T093000Z
const stamp = (at) => at.toISOString().replace(/[-:]|\.\d+/g, "");

// Not URLSearchParams: Outlook shows its "+" instead of a space.
const address = (url, values) => `${url}?${Object.entries(values).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")}`;
const words = (link) => `Join the video call: ${link}`;

export const google = ({ title, from, to, link }) => address("https://calendar.google.com/calendar/render", {
  action: "TEMPLATE", text: title, dates: `${stamp(from)}/${stamp(to)}`, details: words(link), location: link,
});

// Accounts for work and school have another address.
export const outlook = ({ title, from, to, link }, host = "outlook.live.com") => address(`https://${host}/calendar/0/deeplink/compose`, {
  path: "/calendar/action/compose", rru: "addevent", subject: title, startdt: from.toISOString(), enddt: to.toISOString(), body: words(link), location: link,
});

// The format is RFC 5545. A line has at most 75 bytes, and goes on in the next one after a space.
export function file({ title, from, to, link }) {
  const safe = (text) => text.replace(/[\\;,]/g, "\\$&").replace(/\s+/g, " ");
  const fold = (line) => {
    const lines = [""];
    let bytes = 0;
    for (const letter of line) {
      const size = new TextEncoder().encode(letter).length;
      if (bytes + size > 74) {
        lines.push("");
        bytes = 0;
      }
      lines[lines.length - 1] += letter;
      bytes += size;
    }
    return lines.join("\r\n ");
  };
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Alap//Calls//EN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    `UID:${new URL(link).pathname.slice(1)}-${stamp(from)}@${new URL(link).hostname}`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(from)}`, `DTEND:${stamp(to)}`, `SUMMARY:${safe(title)}`, `LOCATION:${safe(link)}`, `URL:${link}`,
    `DESCRIPTION:${safe(words(link))}`,
    // Nobody can start the call without you. The other calendars remind you by themselves.
    "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${safe(title)}`, "TRIGGER:-PT10M", "END:VALARM", "END:VEVENT", "END:VCALENDAR", ""].map(fold).join("\r\n");
}

function chosen() {
  const at = (minutes) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes);
  return { title: $("plan-title").value.trim() || "Video call", from: at(minutes), to: new Date(+at(minutes) + length * 60_000), link };
}

function draw() {
  const plan = chosen();
  const isOver = plan.from < Date.now();
  const time = (at) => at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const year = day.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  const date = day.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year });
  $("plan-day").value = date;
  $("plan-time").value = time(plan.from);
  $("plan-length").value = LENGTHS.flatMap(([, values]) => values).find(([value]) => value === length)[2];
  $("plan-when").textContent = isOver ? "This time is already over." : `${date}, ${time(plan.from)} to ${time(plan.to)}`;
  const ready = Boolean(link && !isOver);
  const places = ready ? { "to-google": google(plan), "to-outlook": outlook(plan), "to-work": outlook(plan, "outlook.office.com") } : {};
  for (const id of ["to-google", "to-outlook", "to-work"]) {
    // A link without an address cannot be pressed.
    if (ready) $(id).href = places[id];
    else $(id).removeAttribute("href");
    $(id).setAttribute("aria-disabled", !ready);
  }
  $("to-file").disabled = !ready;
  $("plan-copy").disabled = !link;
  $("plan-link").textContent = link?.replace(/^https?:\/\//, "") ?? "Making your link...";
}

export async function open() {
  const mine = ++opened;
  link = null;
  const next = new Date(Date.now() + 30 * 60_000);
  next.setHours(next.getHours() + 1, 0, 0, 0);
  picker.close();
  day = new Date(next.getFullYear(), next.getMonth(), next.getDate());
  minutes = next.getHours() * 60;
  length = 30;
  $("plan-title").value = "";
  draw();
  const reply = await fetch("/link", { method: "POST", headers: { authorization: `Bearer ${await token()}` } });
  if (!reply.ok) throw new Error("Could not make a link. Please try again.");
  const code = await reply.text();
  if (mine !== opened) return;
  link = `${location.origin}/${code}`;
  draw();
}

$("plan-title").oninput = draw;
picker.forDay($("plan-day"), () => day, (chosen) => { day = chosen; draw(); });
picker.forTime($("plan-time"), () => minutes, (chosen) => { minutes = chosen; draw(); });
picker.forOne($("plan-length"), LENGTHS, () => length, (chosen) => { length = chosen; draw(); });
$("plan").onsubmit = (event) => event.preventDefault();
// The page may be open for a long time, and then the time is over.
for (const id of ["to-google", "to-outlook", "to-work"]) $(id).addEventListener("click", draw);

$("to-file").onclick = () => {
  draw();
  if ($("to-file").disabled) return;
  const url = URL.createObjectURL(new Blob([file(chosen())], { type: "text/calendar" }));
  const save = document.createElement("a");
  save.href = url;
  save.download = "alap-call.ics";
  save.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

$("plan-copy").onclick = async () => {
  await navigator.clipboard.writeText(link);
  $("plan-link").textContent = "Link copied";
  setTimeout(draw, 2000);
};
