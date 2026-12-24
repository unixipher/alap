// The colored circles that stand for people.

const HUES = [18, 345, 288, 258, 222, 198, 172]; // colors that white letters are easy to read on

// The same person always has the same color.
export function hueOf(name) {
  let sum = 0;
  for (const letter of name) sum = (sum * 31 + letter.codePointAt(0)) % 9973;
  return HUES[sum % HUES.length];
}

// "Asha Sen" becomes "AS".
export function initials(name) {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : words;
  return letters.map((word) => [...word][0] ?? "").join("").toUpperCase() || "?";
}

// A colored circle with the initials, or the photo from Google.
export function paint(element, name, photo) {
  element.style.setProperty("--hue", hueOf(name));
  element.textContent = initials(name);
  if (!photo) return;
  const image = new Image();
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  image.onload = () => element.replaceChildren(image);
  image.src = photo;
}
