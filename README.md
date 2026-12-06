# Vesper

A voice assistant for Windows with a holographic dashboard. Say **"Hey Vesper"**
(or press **Ctrl+Alt+Space**, or type), and he answers out loud, opens and closes
your programs, finds your files, sets reminders, remembers what you tell him, and —
if you allow it — works your PC for you.

He runs on one of two plans, switchable at any time in Settings:

- **Free** — Google's Gemini, with your own free Gemini key from
  [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Costs nothing; Google
  limits how much you can use per minute and per day, and on the free tier may use
  your conversations to improve its products.
- **Paid** — Anthropic's Claude, with your own Anthropic API key. More capable,
  especially at working your PC; billed by Anthropic per use.

Vesper is independent software. It is not made or endorsed by Anthropic, and it
has nothing to do with Marvel or Disney.

---

## Installing

1. Run **Vesper-Setup-1.0.0.exe**. It installs for your Windows account only and
   needs no administrator rights. Windows may warn that the publisher is unknown
   (see *Code signing* in [DISTRIBUTING.md](DISTRIBUTING.md)); choose
   **More info → Run anyway** if you trust where you got it.
2. Vesper starts and opens his **setup** screen. You need:
   - **A key for your plan.** Free: sign in at
     [aistudio.google.com/apikey](https://aistudio.google.com/apikey) and press
     *Create API key* (no card needed). Paid: create an account at
     [console.anthropic.com](https://console.anthropic.com/), add a payment method
     under *Billing*, and make a key under *API Keys*. A Claude.ai subscription is
     separate and cannot be used for either.
   - Your name, and how you would like to be addressed.
   - A voice, and which **permissions** to give him. Only *opening programs* is on
     to start with; full file access, mouse-and-keyboard control, administrator
     requests and the phone link are each explained and off until you turn them on.
3. Press **Save and start Vesper**.

Requirements: Windows 10 (1809) or 11, 64-bit; Google Chrome or Microsoft Edge;
an internet connection. The *George* voice needs a graphics card with WebGPU
(most made since 2016); without one, Vesper uses the standard voice.

## Using him

| | |
|---|---|
| **Hey Vesper** | Wake him and speak. Works while his window is open. |
| **Ctrl+Alt+Space** | Show or hide his window, from anywhere. |
| **Typing** | Type in the "Ask Vesper anything" box under the globe. Typed questions get full written answers, code included. |
| **Tray icon** | Closing the window keeps him running in the tray. Right-click it for *Settings*, *About and licences*, *Restart* and *Quit*. |

Things to try: *"Open Spotify."* · *"Close Chrome."* · *"Remind me at five to call
home."* · *"Set a ten-minute timer."* · *"Remember that my exam is on the fourth of
June."* · *"Show me all my apps."* · *"What's the weather?"* · *"Good morning."* ·
*"Pause the music."* · *"What song is this?"* · *"Diagnose my computer."*

The dashboard: the globe pulses while he listens or works; anything he opens
gets a launch card; *World Clock → View all* shows every country's time, with
search; *Active Processes → View all* lists every running program. The layout
fits any screen from a phone-sized window to 4K and ultrawide.

The natural voice, George, is made on the processor by the bridge (Kokoro-82M
through ONNX Runtime). It downloads once (about 330 MB) and needs a recent
Microsoft Visual C++ runtime, which the installer updates through winget if the
PC's is too old; without it Vesper uses the Windows voice.

## Your data

Everything about you — settings and API key, memory, reminders, paired phones, the
log — is kept in `%LOCALAPPDATA%\Vesper` on your PC. Uninstalling asks whether to
delete it. What you say to Vesper is sent to Anthropic to be answered; see
*About and licences* in the tray menu for exactly what leaves your PC.

## The phone app

With the phone link on in settings, Vesper can be used from an Android phone: talk
to him, browse and download your files, and use the PC controls. It works anywhere
through [Tailscale](https://tailscale.com) (free for personal use), installed on
both the PC and the phone with the same account. Then:

1. On the phone, with Tailscale on, open `http://<your-pc-name>/Vesper.apk` in
   Chrome and install it (the address is shown on the PC: dashboard → phone button).
2. Open Vesper on the phone, enter that address, and type the pairing code the PC
   shows. Only paired phones can connect, and you can remove one at any time.

## Uninstalling

*Settings → Apps → Vesper → Uninstall*, or *Uninstall Vesper* in the Start menu.

---

## For developers

Vesper is a React + Three.js interface served on `localhost:5173`, a Node "bridge"
on `localhost:8787` that runs Claude through the Claude Agent SDK, and a small C#
tray launcher. See [DISTRIBUTING.md](DISTRIBUTING.md) to build the installer.

Running from source: `npm install`, put your settings in a `.env.local` file
(see `.env.example` — with one present there is no setup screen), then
`npm start` (development server) or `Start Vesper.cmd` (the app, in the tray).

## Licence

MIT — see [LICENSE](LICENSE). Vesper is derived from
[adewaskar/jarvis](https://github.com/adewaskar/jarvis) by Aditya Dewaskar, also
MIT. "Mechanolith" by Kevin MacLeod (incompetech.com), CC BY 4.0; the start-up
and background sounds (`scripts/make-sounds.mjs`) and the globe and its rings
(`src/ui/Focus.tsx`) are Vesper's own. The voice's pronunciation comes from
eSpeak NG (GPL-3.0, inside the `phonemizer` package) and its image library
includes libvips (LGPL-3.0); both licences and their source locations are in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), with every other third-party
licence. Weather from [Open-Meteo](https://open-meteo.com), CC BY 4.0.
