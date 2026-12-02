# Sign-in

screenplay records in a fresh headless Chromium, so a take of a signed-in app loads a saved sign-in: `_shared/auth/local/state.json` in the videos workspace, a Playwright storage state with cookies, local storage, and IndexedDB. `_shared/base.ts` loads it into every scenario when it exists, and the test harnesses load it too. Without it, takes start signed out, which is all a [public page](#public-pages) needs. On macOS, `npm run signin` writes it by borrowing the sessions of the user's everyday Chrome. [Alternatives](#alternatives) cover other systems and other browsers.

## How `npm run signin` works

`_shared/auth/signin.mjs` runs these steps, from the workspace:

1. **Read the config.** `browser.chromeProfile` names the Chrome profile, by its name in Chrome's profile menu or its folder name, such as `Default`. `signin.sites` lists the sites, and `--only "<site name>[,<site name>]"` narrows them to the sites a take opens. `npm run signin -- --help` prints both and touches nothing else. With no sites, it says there's nothing to sign in to and exits before it reads Chrome. Off macOS it stops here.
2. **Copy the cookies.** It finds the profile in Chrome's `Local State`, copies the profile's cookie database, and decrypts the values with the key macOS keeps in the Keychain as "Chrome Safe Storage". The first run makes macOS ask for Keychain access, and the user clicks Always Allow. It copies only cookies whose host is in a site's `cookieHosts`, and never prints a cookie value.
3. **Renew a stale session in Chrome.** When a site's session cookie has less than `session.minMinutes` left, it opens the site in the user's everyday Chrome, in that profile, on their screen. Then it checks Chrome's cookies every 5 seconds, for up to 150 seconds, for a fresh session. If the user isn't signed in there, they sign in in that window.
4. **Merge the saved page data.** It adds the local storage and IndexedDB saved in `_shared/auth/local/page-data.json`, keeping only the origins in each site's `pageData`. Some apps need this data to get past first-visit dialogs; each app note says what its app keeps there.
5. **Prove each site headless.** It opens every site in one fresh headless Chromium with those cookies and that page data, and waits up to 45 seconds, twice, for the site's `ready` target. When a site fails, it opens Chrome once more for 60 seconds, since a server can end a session its cookie still calls current, and tries again.
6. **Save.** When every site passes, it writes `state.json`, and rewrites `page-data.json` with the current page data of the `pageData` origins. With `--only`, it replaces only those sites' cookies and page data, and keeps what the files already hold for the other sites. When any site fails, it saves a screenshot of that page to `_shared/auth/local/failed-<site>.png` and saves nothing, so one failing site blocks the others in the same run; `--only` leaves out a site that isn't signed in yet.

Steps 3 and 5 are why `npm run signin` belongs to the user in an autonomous run: they can open the user's Chrome on their screen and wait for them. Agents check the saved sign-in headless instead, by [Check the saved sign-in](#check-the-saved-sign-in).

Done when every site prints "signed in, session good for …".

## Sites

Each entry in `signin.sites` in `config.local.json` has these fields:

| Field         | What it holds                                                                                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | The site's label in messages, such as "Admin console"                                                                                                                                                                                                                                                                           |
| `url`         | The page to prove, which is the page the takes open first                                                                                                                                                                                                                                                                       |
| `cookieHosts` | Every cookie host to copy, in both forms Chrome stores: `host` for the site's own cookies and `.host` for its domain cookies. Include the login provider's hosts, such as the single sign-on host the site redirects to when signed out.                                                                                        |
| `session`     | The cookie that ends the session and the fewest minutes it must have left: `{ "jwtCookie": "<name>", "minMinutes": N }` for a JWT, whose `exp` it reads, or `{ "cookie": "<name>", "minMinutes": N }` for any other cookie, whose expiry it reads. A browser-session cookie counts as open-ended, and step 5 is the real check. |
| `ready`       | What only shows once the page is signed in and usable: `{ "css": "<selector>" }`, or `{ "role": "<role>", "name": "<text>" }`, where the name matches case-insensitively as part of the element's name                                                                                                                          |
| `pageData`    | The origins, such as `https://app.example.com`, whose local storage and IndexedDB to keep                                                                                                                                                                                                                                       |

## Add a site

A site needs an account the user can already sign in with. Until they have one, leave the site out; videos of [public pages](#public-pages) need no sign-in and work meanwhile. For access, the user asks the app's admin. Add the site once they can sign in.

Write the config first; the user's part comes last.

1. **Start the entry.**

   ```text
   Does the app's note, or an add-on's setup steps, carry a ready-made entry for this app?
   ├── Yes → copy it into `signin.sites` and fill in its placeholders. Steps 3 to 5 are already done.
   └── No  → write a new entry with the fields in Sites. Set `name` and `url` now; steps 2 to 5 fill in the rest.
   ```

2. **Find the login host,** headless. Open the site's `url` signed out and note the host the page ends on, such as a single sign-on provider's. Add it to `cookieHosts` in both forms, `host` and `.host`. From the workspace:

   ```sh
   node --input-type=module -e '
   import { chromium } from "playwright";
   const browser = await chromium.launch();
   const page = await browser.newPage();
   await page.goto(process.argv[1], { waitUntil: "domcontentloaded" }).catch(() => {});
   await page.waitForTimeout(8000);
   console.log(new URL(page.url()).host);
   await browser.close();' "<site url>"
   ```

3. **Other cookie hosts,** for a new entry. This one waits for step 6: with the user signed in in Chrome, DevTools' Application > Cookies lists every host that set cookies on the page. Add each one the site and its login provider use, in both forms.
4. **The session cookie and ready target,** for a new entry. The session cookie is the one whose expiry ends the sign-in, often a JWT or a session ID. The ready target is an element that renders only when the app is signed in and ready to use, such as the chat input. Set `minMinutes` to at least the longest recording session.
5. **Set `pageData`** to the site's own origin, and add others only when the app stores what it needs somewhere else.
6. **The user signs in.** For an app whose first visit shows a dialog, such as a terms notice, they first capture its page data by [First run without saved page data](#first-run-without-saved-page-data): signin takes only cookies from Chrome, so a dialog accepted in Chrome comes back in screenplay's browser whenever the app keeps that choice in local storage. Then they open the site's `url` in Chrome, with the configured profile, and sign in.
7. **Run `npm run signin -- --only "<site name>"`,** or have the user run it in an autonomous run. The other sites keep their saved sign-in. Done when the new site prints "signed in".
8. **Record the site** in the app's note, where [prep.md](prep.md#1-read-the-app-notes) says new app facts go: its sign-in, login host, session length, and what its page data holds.

## Check the saved sign-in

These checks run headless and read only the saved state; they never open Chrome. Run them from the workspace.

Minutes left on each site's session cookie. It prints no cookie values:

```sh
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { setting } from "./_shared/config.mjs";
const { cookies } = JSON.parse(readFileSync("_shared/auth/local/state.json", "utf8"));
for (const { name, session, cookieHosts } of setting("signin.sites")) {
  const c = cookies.find((c) => c.name === (session.jwtCookie ?? session.cookie) && cookieHosts.includes(c.domain));
  const exp = !c ? null : session.jwtCookie ? JSON.parse(Buffer.from(c.value.split(".")[1], "base64url")).exp : c.expires;
  console.log(`${name}: ${!c ? "no session cookie" : exp < 0 ? "a browser-session cookie" : `${Math.round((exp - Date.now() / 1000) / 60)} minutes left, ${session.minMinutes} needed`}`);
}'
```

A cookie's time left isn't proof, because a server can end a session early: some apps end one after 30 idle minutes. To prove each site loads, open it headless with the saved state and wait for its `ready` target, as step 5 does:

```sh
node --input-type=module -e '
import { chromium } from "playwright";
import { setting } from "./_shared/config.mjs";
const browser = await chromium.launch();
const context = await browser.newContext({ storageState: "_shared/auth/local/state.json", viewport: { width: 1920, height: 1080 } });
for (const site of setting("signin.sites")) {
  const page = await context.newPage();
  await page.goto(site.url, { waitUntil: "domcontentloaded" }).catch(() => {});
  const { css, role, name } = site.ready;
  const target = css ? page.locator(css) : page.getByRole(role, { name: new RegExp(name, "i") });
  const ok = await target.first().waitFor({ timeout: 45000 }).then(() => true, () => false);
  console.log(`${site.name}: ${ok ? "signed in" : `not signed in; the page ended at ${new URL(page.url()).host}`}`);
}
await browser.close();'
```

A site that ends on its login provider's host needs the user to sign in again.

## First run without saved page data

A new user has no `page-data.json`, so step 4 adds nothing. That matters for an app whose first visit shows a dialog, such as a terms notice or a product tour, and that keeps the dismissal in the browser's local storage. signin copies Chrome's cookies but not its local storage, so a dialog dismissed in Chrome comes back in screenplay's browser. Two things can happen on the first run:

- The dialog hides the `ready` target. Then step 5 fails for that site, says there's no saved page data for it yet, and saves nothing for any site.
- The ready check passes behind the dialog. Then every take opens under it.

An app that keeps nothing it needs in local storage loads with cookies alone, and skips this section. The app's note says which kind the app is.

To get past the dialog, the user captures the page data once, in screenplay's own browser, from the workspace:

1. The user runs `npx screenplay login --url "<the site's url>" -o _shared/auth/local/login.json`. A Chromium window opens. They sign in, dismiss every dialog, and wait for the page's `ready` target. Then they press Enter in the terminal, or close the window, to save.
2. Merge that page data into `page-data.json`, keeping what's already saved for other sites, then delete `login.json`, which also holds a live sign-in:

   ```sh
   node --input-type=module -e '
   import { existsSync, readFileSync, writeFileSync } from "node:fs";
   const file = "_shared/auth/local/page-data.json";
   const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).origins : [];
   const fresh = JSON.parse(readFileSync("_shared/auth/local/login.json", "utf8")).origins;
   writeFileSync(file, JSON.stringify({ origins: [...new Map([...saved, ...fresh].map((o) => [o.origin, o])).values()] }), { mode: 0o600 });'
   rm _shared/auth/local/login.json
   ```

3. The user runs `npm run signin`. It merges the new page data, proves each site, and from then on keeps the page data current itself.

Step 1 is untested against a login provider that admits only managed browsers, which may refuse screenplay's Chromium. Done when every site prints "signed in" and a headless proof shows the page clear of dialogs.

## Public pages

A video of pages anyone can open, such as a public docs site or repository, needs no sign-in. Leave `signin.sites` empty, and skip `npm run signin`, which would say there's nothing to sign in to and exit before it reads Chrome. With no `state.json`, `base.ts` loads nothing, and every take starts signed out.

When the workspace also has sites for other videos, a take of public pages still needs no sign-in: only a take that opens a site does, and `--only` signs in just that site. With no `state.json` yet, `base.ts` prints a note that the take starts signed out; for a public page, that's expected.

## Alternatives

Use one when the user isn't on macOS, doesn't use Chrome, or wants a sign-in apart from their everyday browser.

- **screenplay's own login:** a one-time manual sign-in in screenplay's Chromium, on any system. The user runs, from the workspace:

  ```sh
  npx screenplay login --url "<site url>" -o _shared/auth/local/state.json
  ```

  They sign in in the window it opens, get past any first-visit dialogs, then press Enter or close the window. For several sites, they open each site in its own tab of that window and sign in to each before saving, since the file holds only what that window saw. `--wait-for-url <regex>` saves as soon as a page URL matches, with no terminal needed, and `--timeout <seconds>` gives up with an error; `npx screenplay login --help` lists the rest.

  It writes the same saved state `npm run signin` does, so scenarios and [the checks](#check-the-saved-sign-in) work unchanged. The session lasts as long as the site allows; the user runs it again when the check shows a site signed out.

- **A scripted login,** for an app with a test account and a password form: sign in inside the scenario's `explore.setup`, reading the account from a secrets file, as the login example in [screenplay-scenarios](../../screenplay-scenarios/SKILL.md#logged-in-apps) does. It fits sandbox apps without single sign-on, and needs no site in `signin.sites`.
