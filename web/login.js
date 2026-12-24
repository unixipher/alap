// Google login, with Clerk.

let clerk = null;

function script(src, key) {
  return new Promise((done, fail) => {
    const tag = document.createElement("script");
    tag.src = src;
    tag.crossOrigin = "anonymous";
    tag.dataset.clerkPublishableKey = key;
    tag.onload = done;
    tag.onerror = () => fail(new Error("Could not load the login. Check your internet and load this page again."));
    document.head.append(tag);
  });
}

// Calls `next` with the person who is logged in, or null, each time that changes.
export async function onUser(next) {
  const { clerkKey } = await (await fetch("/settings.json")).json();
  if (!clerkKey) throw new Error("Login is not set up yet. Put CLERK_PUBLISHABLE_KEY in the file .env and start alap again.");
  const address = atob(clerkKey.split("_")[2]).slice(0, -1);
  await script(`https://${address}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, clerkKey);
  clerk = window.Clerk;
  await clerk.load();

  if (location.pathname === "/sso-callback") {
    // Google sent the person back to us. Clerk finishes the login and opens the page they came from.
    const back = sessionStorage.back ?? "/";
    try {
      return await clerk.handleRedirectCallback({
        signInUrl: "/", signUpUrl: "/", signInForceRedirectUrl: back, signUpForceRedirectUrl: back,
      });
    } catch (error) {
      console.error(error);
      history.replaceState(null, "", back);
      throw new Error("Login did not work. Please try again.");
    }
  }

  let last;
  const tell = (user) => {
    if (last === (user?.id ?? null)) return;
    last = user?.id ?? null;
    const email = user?.primaryEmailAddress?.emailAddress ?? "";
    next(user ? { name: user.fullName || email.split("@")[0] || "Someone", email, photo: user.hasImage && user.imageUrl } : null);
  };
  tell(clerk.user);
  clerk.addListener(({ user }) => user !== undefined && tell(user));
}
