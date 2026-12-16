# Soundbench

A self-hosted audio editor that runs in your browser. Open a file, cut it up, clean it up, add effects and export it, with everything stored on your own server.

- **Waveform editing:** zoom from the whole file down to individual samples, select with click and drag, add markers, and undo up to 40 steps.
- **Edit:** cut, copy, paste, mix paste (with levels and polarity invert), delete, trim/crop, mute, insert silence.
- **Process:** normalize (peak, or average RMS with a gate and a choice of what happens on clipping), volume, quick fades plus five fade curves, DC offset removal, auto trim of quiet edges, reverse, invert polarity, channel conversion, pan and stereo width, pitch/speed (varispeed).
- **Effects:** 10-band graphic EQ, parametric filter (high/low-pass, band-pass, notch, peak, shelves), compressor/limiter, noise gate, delay/echo, chorus/flanger, reverb, distortion. Each has presets and a 15-second **Preview**.
- **Statistics:** peak, RMS, crest factor, DC offset, zero crossings and clipped samples per channel, with click-to-jump positions.
- **Export:** WAV (16/24-bit with TPDF dither, or 32-bit float), FLAC, MP3 (CBR or VBR), Ogg Vorbis, Opus and M4A/AAC. You can resample, mix down to mono and add tags, then download the result or save it to the library.
- **Library:** uploaded files are kept on the server. **Save** writes your edits back in the file's own format.

Processing runs in the browser at 32-bit float. The server stores files and uses FFmpeg for the compressed formats.

## Run it

Put [`compose.yaml`](compose.yaml) and [`.env.example`](.env.example) in a folder, then:

```bash
cp .env.example .env     # set AUTH_USER and AUTH_PASS
docker compose up -d
```

Then open `http://<server>:1180`. The image `ghcr.io/slinky34/soundbench` runs on amd64 and arm64. To update:

```bash
docker compose pull && docker compose up -d
```

To build the image yourself, clone the repo and swap `image:` for `build: .` in `compose.yaml`.

| Setting | Default | What it does |
|---|---|---|
| `SOUNDBENCH_PORT` | `1180` | Port on the host |
| `AUTH_USER` / `AUTH_PASS` | empty | Turns on a login prompt (HTTP Basic). Without these, **anyone who can reach the port can read, change and delete your files**. |
| `MAX_UPLOAD_MB` | `1024` | Largest upload or export |

Files live in the `soundbench-data` Docker volume. Back it up with:

```bash
docker run --rm -v soundbench-data:/data -v "$PWD":/backup alpine tar czf /backup/soundbench-data.tgz -C /data .
```

To use it from outside your network, put it behind a reverse proxy with HTTPS, such as Caddy, Traefik or Nginx Proxy Manager. Basic auth sends the password in a way anyone on the network path can read unless the connection is HTTPS.

### Without Docker

You need Node.js 20 or later. FFmpeg is optional, but without it you can only export WAV.

```bash
npm start            # http://localhost:1180, files in ./data
npm test
```

## Keyboard

| Key | Action |
|---|---|
| Space | Play / stop |
| L | Loop the selection |
| Ctrl+X / C / V | Cut / copy / paste |
| Ctrl+M | Mix paste |
| Delete | Delete the selection |
| Ctrl+T | Trim/crop to the selection |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| M | Add a marker |
| Double-click | Select between markers |
| ↑ / ↓, Ctrl+wheel | Zoom |
| Alt+wheel | Vertical zoom |
| Ctrl+S / Ctrl+E | Save / export |

Press `?` in the app for the full list.

## Limits

- The whole file is held in memory as 32-bit float, about 23 MB per stereo minute at 48 kHz, so very long recordings need plenty of RAM. Each undo step can also keep another copy.
- Edits always apply to every channel. You can't select just one side of a stereo file.
- Markers are kept only while the file is open. They aren't written into exported files.
- Pitch/speed changes the length along with the pitch, like speeding up tape. There's no pitch shift that keeps the duration.
- The app can't record from a microphone.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/health` | Version and whether FFmpeg is available |
| GET / POST | `/api/files[?name=]` | List the library / upload (raw body) |
| GET / PATCH / PUT / DELETE | `/api/files/:id` | Details / rename (`{"name"}`) / replace audio / delete |
| GET | `/api/files/:id/audio[?download]` | The original file (supports Range) |
| GET | `/api/files/:id/decode` | Converted to 32-bit float WAV by FFmpeg |
| POST | `/api/export?format=&…` | Encode a WAV body to `mp3`, `flac`, `ogg`, `opus`, `m4a` or `wav` |

## Disclaimer

- **No warranty.** This is a personal hobby project, provided **as is**, without warranty of any kind. You use it at your own risk. I'm not liable for lost data, broken setups, account problems or any other damage that comes from using it (see the license for the full terms). Keep backups.
- **Unofficial.** Soundbench is an independent project. It is not affiliated with, endorsed by or sponsored by FFmpeg or any audio software or service. Those names and any related logos and trademarks belong to their owners and are used here only to describe what the app works with.
- **Third-party services.** You are responsible for following the terms of service of anything you connect it to, and the laws where you live. Outside services can change or shut off their APIs at any time, which can break features without notice.
- **AI-assisted code.** Much of this project was written with the help of AI coding tools (Anthropic's Claude) and then reviewed and tested by me. It can still contain bugs or security problems that a careful human author would have caught, so read the code before you trust it with anything important.
- **Security.** Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).
- **Third-party software.** Open-source components this project uses, and their licenses, are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
