// Our own pickers for a day, a time, and one of a few things. They open under the field that shows the value.

const panel = document.getElementById("picker");
let owner = null; // the field whose picker is open

export function close(focus = false) {
  if (!owner) return;
  panel.hidden = true;
  owner.setAttribute("aria-expanded", false);
  if (focus) owner.focus();
  owner = null;
}

function open(field, name, ...children) {
  close();
  owner = field;
  field.setAttribute("aria-expanded", true);
  panel.className = name;
  panel.setAttribute("aria-label", field.dataset.name);
  panel.replaceChildren(...children);
  panel.style.top = `${field.offsetTop + field.offsetHeight + 8}px`;
  panel.hidden = false;
  panel.scrollIntoView({ block: "nearest" });
  panel.querySelector("[aria-pressed=true]")?.focus({ preventScroll: true });
}

document.addEventListener("pointerdown", ({ target }) => !panel.contains(target) && !owner?.contains(target) && close());
panel.addEventListener("focusout", ({ relatedTarget }) => relatedTarget && !panel.contains(relatedTarget) && relatedTarget !== owner && close());
panel.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.stopPropagation();
  close(true);
});

function add(tag, text, name = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = name;
  return element;
}

function chip(text, label, pressed, action) {
  const button = add("button", text, "circle chip");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", pressed);
  button.onclick = action;
  return button;
}

function round(icon, label, action) {
  const button = add("button", "", "circle tiny");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.innerHTML = `<svg><use href="#i-${icon}"/></svg>`;
  button.onclick = action;
  return button;
}

// Shows a picker, or closes it when it is open already.
function onPress(field, show) {
  field.onclick = () => (owner === field ? close() : show());
  field.onkeydown = (event) => {
    if (!["Enter", " ", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    show();
  };
}

const sameDay = (a, b) => a.toDateString() === b.toDateString();
const plus = (day, days) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
// The same day in another month, or the last one there: January 31 becomes February 28
const inMonth = (day, months) => new Date(day.getFullYear(), day.getMonth() + months, Math.min(day.getDate(), new Date(day.getFullYear(), day.getMonth() + months + 1, 0).getDate()));

export function forDay(field, get, set) {
  onPress(field, () => {
    const today = plus(new Date(), 0);
    let at = get() < today ? today : get(); // the day that the keyboard is on
    const title = add("strong", "");
    title.setAttribute("aria-live", "polite");
    const go = (day, focus) => {
      at = day < today ? today : day;
      draw();
      if (focus) grid.querySelector("[tabindex='0']").focus();
    };
    const before = round("back", "Month before", () => go(inMonth(at, -1)));
    const next = round("arrow", "Next month", () => go(inMonth(at, 1)));
    const head = add("div", "", "row");
    head.append(before, title, next);
    const grid = add("div", "", "days");
    function draw() {
      title.textContent = at.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      before.disabled = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth();
      const first = new Date(at.getFullYear(), at.getMonth(), 1);
      const count = new Date(at.getFullYear(), at.getMonth() + 1, 0).getDate();
      const names = ["S", "M", "T", "W", "T", "F", "S"].map((name) => {
        const element = add("span", name, "quiet");
        element.ariaHidden = "true";
        return element;
      });
      const days = Array.from({ length: count }, (_, n) => {
        const day = plus(first, n);
        const label = day.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
        const one = chip(n + 1, label, sameDay(day, get()), () => { set(day); close(true); });
        one.disabled = day < today;
        one.tabIndex = sameDay(day, at) ? 0 : -1;
        if (sameDay(day, today)) one.setAttribute("aria-current", "date");
        return one;
      });
      days[0].style.gridColumnStart = first.getDay() + 1;
      grid.replaceChildren(...names, ...days);
    }
    grid.onkeydown = (event) => {
      const days = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
      const months = { PageUp: -1, PageDown: 1 }[event.key];
      if (!days && !months) return;
      event.preventDefault();
      go(days ? plus(at, days) : inMonth(at, months), true);
    };
    draw();
    open(field, "for-day", head, grid);
  });
}

// The value is the number of minutes since midnight.
export function forTime(field, get, set) {
  onPress(field, () => {
    const all = []; // [chip, is it on?]
    const group = (name, values, isOn, change) => {
      const element = add("div", "", "chips");
      element.setAttribute("role", "group");
      element.setAttribute("aria-label", name);
      element.append(...values.map(([value, text, label]) => {
        const one = chip(text, label, isOn(value), () => {
          set(change(value));
          for (const [other, on] of all) other.setAttribute("aria-pressed", on());
        });
        all.push([one, () => isOn(value)]);
        return one;
      }));
      return element;
    };
    const hour = () => Math.floor(get() / 60);
    const minute = () => get() % 60;
    const half = () => Math.floor(hour() / 12);
    const two = (n) => String(n).padStart(2, "0");
    const hours = group("Hour", Array.from({ length: 12 }, (_, n) => [n, n || 12, `${n || 12} o'clock`]), (n) => hour() % 12 === n, (n) => (half() * 12 + n) * 60 + minute());
    const minutes = group("Minute", Array.from({ length: 12 }, (_, n) => [n * 5, two(n * 5), `${n * 5} minutes`]), (n) => minute() === n, (n) => hour() * 60 + n);
    const halves = group("Morning or afternoon", [[0, "AM", "AM"], [1, "PM", "PM"]], (n) => half() === n, (n) => (n * 12 + (hour() % 12)) * 60 + minute());
    const done = round("check", "Done", () => close(true));
    done.classList.replace("tiny", "small");
    done.classList.add("main");
    const foot = add("div", "", "row");
    foot.append(halves, done);
    open(field, "for-time", add("span", "Hour", "quiet"), hours, add("span", "Minute", "quiet"), minutes, foot);
  });
}

// `groups` are [name, [[value, text, label]]].
export function forOne(field, groups, get, set) {
  onPress(field, () => open(field, "for-one", ...groups.map(([name, values]) => {
    const group = add("div", "");
    const element = add("div", "", "chips");
    element.append(...values.map(([value, text, label]) => chip(text, label, get() === value, () => { set(value); close(true); })));
    group.append(add("span", name, "quiet"), element);
    return group;
  })));
}
