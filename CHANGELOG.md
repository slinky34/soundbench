# Changelog

## 0.1.1 — 2026-11-29

- The default port is now 1180, both on the host and inside the container. If you set `SOUNDBENCH_PORT` in `.env`, that still wins.

## 0.1.0 — 2026-11-29

First release.

- Browser waveform editor with zoom, selection, markers, overview strip, level meters and 40-step undo.
- Edit, process and effects tools with presets and preview.
- Statistics panel.
- Export to WAV, FLAC, MP3, Ogg Vorbis, Opus and M4A, with resampling, mono mixdown and tags.
- Server-side library with upload, rename, replace, delete and download.
- Docker Compose setup with optional password protection.
