# Audio credits

| File | What it is | Licence |
|---|---|---|
| `boot-music.wav` | Vesper's start-up swell | Vesper's own, MIT (see LICENSE) |
| `ambient.wav` | The quiet bed under the interface | Vesper's own, MIT (see LICENSE) |
| `work.mp3` | *Mechanolith* by Kevin MacLeod — rises while a tool is running | Creative Commons: By Attribution 4.0 |

`boot-music.wav` and `ambient.wav` are synthesised by `scripts/make-sounds.mjs`
from plain maths — no recordings, no samples. Run it again to remake them.

The project Vesper grew from shipped a different start-up clip, with a recorded
voice saying "I am JARVIS", and a background recording of unknown origin. Both
were removed: one said the wrong name, and neither came with a licence Vesper
could pass on.

## Attribution for *Mechanolith*

Required wherever people can see it (Vesper shows it under *About and
licences*; put it in a video's description if you film him):

```
"Mechanolith" by Kevin MacLeod (incompetech.com)
Licensed under Creative Commons: By Attribution 4.0
http://creativecommons.org/licenses/by/4.0/
```

## Replacing them

Drop in a file with the same name and it takes over. The short interface sounds —
wake pips, tool ticks, the completion chime — are synthesised in Web Audio in
`src/lib/sfx.ts`, so there is nothing to download and nothing to credit.
