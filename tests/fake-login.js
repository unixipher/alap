// Takes the place of web/login.js in tests, so they need no Google account.
// Open a page as someone with "?as=Asha Sen". The rest of the app and the server are real.

const name = new URLSearchParams(location.search).get("as");
const person = (name) => ({ name, email: `${name.split(" ")[0].toLowerCase()}@mail.com` });
let me = name && person(name);
let tell;
export const onUser = async (next) => { tell = next; next(me || null); };
export const login = async () => tell((me = person("Ravi Das")));
export const logout = async () => tell((me = null));
export const token = async () => me.name;
