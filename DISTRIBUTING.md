# Distributing Vesper

What it takes to build the installer and give Vesper to other people, and the
obligations that come with doing so. This is practical guidance, not legal advice.

## Building the installer

Needs Node.js, this project's `node_modules` (`npm install`), and
[Inno Setup 6](https://jrsoftware.org/isinfo.php). The Android SDK is optional (it
adds the phone app).

```
powershell -ExecutionPolicy Bypass -File installer\build.ps1
```

The result is `installer\output\Vesper-Setup-<version>.exe`. The script refuses to
run while a `.env.local` exists in the project, because its `VITE_` values would be
built into the interface and handed to everyone. Raise the version in
`package.json` for each release; installing a newer version over an older one keeps
the person's settings.

## Obligations

### Anthropic

- **Each person uses their own API key.** Anthropic does not allow third-party
  apps built on the Claude Agent SDK to sign people in with their Claude.ai
  subscription unless Anthropic has approved it. Vesper therefore asks for an API
  key and never uses a Claude Code login. Do not change that without approval.
- **The Claude Agent SDK is proprietary**, not open source: "© Anthropic PBC. All
  rights reserved", used under Anthropic's Commercial Terms of Service and the legal
  agreements at https://code.claude.com/docs/en/legal-and-compliance. Vesper ships
  it, as apps built on it are expected to, and anyone distributing Vesper is bound
  by those terms and by Anthropic's Usage Policy.
- Do not present Vesper as made or endorsed by Anthropic. Calling it "powered by
  Claude" is a factual description; using Anthropic's logos is not allowed without
  permission.

### Open-source licences

- Vesper's own code is MIT. **Keep the LICENSE file**, with both copyright notices
  (yours and Aditya Dewaskar's), in every copy — the installer does.
- `THIRD_PARTY_NOTICES.txt` carries the licence of every package that ships, and
  `installer\build.ps1` regenerates it. The installer includes it and the app links
  to it (tray → *About and licences*).
- **Music** (Kevin MacLeod, CC BY 4.0) must be credited where users can see it. The
  *About* page does this; if you show Vesper in a video, put the credit from
  `public/audio/CREDITS.md` in the description.

### The name

"Vesper" was chosen to replace "J.A.R.V.I.S.", which with the Iron Man designs it
came with belongs to Marvel. Before publishing widely — an app store, a website —
**search the trademark registers** in the places you will distribute (for example
USPTO TESS, the EUIPO, and your own country's office) for "Vesper" in software
(Nice class 9 and 42). If it is taken, the name appears in `package.json`,
`installer\vesper.iss`, `app\Launcher.cs`, `android\res\values\values.xml` and the
interface text, and can be changed in a single search-and-replace.

## Code signing

Without a signature, Windows SmartScreen shows "Windows protected your PC —
unknown publisher" to everyone who downloads the installer, and many people stop
there. A signature removes "unknown publisher"; SmartScreen's warning fades as a
signed file builds reputation.

1. Buy a code-signing certificate from a certificate authority (Sectigo, DigiCert,
   SSL.com, Certum…), roughly US$100–400 a year. Certum's open-source certificate
   is the cheapest for individuals. Since 2023 these come on a hardware token or a
   cloud signing service rather than as a file.
2. Install the Windows SDK, which provides `signtool.exe`.
3. With a `.pfx` file: set `VESPER_SIGN_PFX` (its path) and `VESPER_SIGN_PASSWORD`,
   then run the build. The launcher, the installer and the uninstaller are signed
   and timestamped. With a token or cloud service, change the `sign` command in
   `installer\build.ps1` to the one your provider gives you.

For sharing with friends, an unsigned installer works: they choose
*More info → Run anyway*.

## The phone app

`android\build.ps1` signs the APK with a key it creates once (`android\keystore.local`,
with its password in `keystore-pass.local`). **Keep both safe and private.** Every
future version must be signed with the same key, or phones will refuse to update
over the old app. To publish on Google Play instead, follow Google's current signing
and policy requirements.

## Before each release

- `node --test test/` passes, and the installer has been installed, set up, used and
  uninstalled on a clean Windows account.
- No personal data in the project: no `.env.local`, no `*.local` files staged.
- `npm audit --omit=dev` reviewed for the packages that ship.
