# Third-party notices

Soundbench is released under the MIT License (see [LICENSE](LICENSE)). The app itself has no npm dependencies. Its Docker image, built on the official `node:22-alpine` image, also contains the software below, which keeps its own license.

## In the Docker image

| Component | License | Project |
|---|---|---|
| Node.js | MIT | <https://github.com/nodejs/node> |
| FFmpeg (Alpine package) | GPL-2.0-or-later / LGPL-2.1-or-later | <https://ffmpeg.org> |
| tini | MIT | <https://github.com/krallin/tini> |

FFmpeg is run as a separate program (it isn't linked into Soundbench). Its source code is available from <https://ffmpeg.org> and from Alpine Linux's package sources (<https://pkgs.alpinelinux.org>). FFmpeg is a trademark of Fabrice Bellard.

Each component is the property of its authors and is distributed under its own license. Full license texts come with each package (in `site-packages`, `node_modules` or the image's `/usr/share/licenses` and `/usr/share/doc` folders) and are available from each project's website. If you notice a missing or wrong entry, please open an issue.
