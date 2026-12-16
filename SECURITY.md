# Security policy

## Supported versions

Only the latest release gets security fixes. Please update to it and check the problem still happens before you report it.

## Reporting a vulnerability

Please **don't open a public issue** for a security problem.

Report it privately through GitHub instead: open the [Security tab](https://github.com/slinky34/soundbench/security) and click **Report a vulnerability** (or go straight to <https://github.com/slinky34/soundbench/security/advisories/new>). Please include:

- what's affected and what an attacker could do with it
- steps to reproduce, or a proof of concept
- the version you tested, and how you run it (Docker Compose, Portainer, etc.)

Soundbench is a one-person hobby project, so there's no bug bounty and no guaranteed response time, but I'll look at every report and reply as soon as I can. Once a fix is released I'm happy to credit you in the changelog if you'd like.

## Running it safely

- Set `AUTH_USER` and `AUTH_PASS` (see `.env.example`) before anyone else can reach it. Without them Soundbench has no login, so anyone who can open the page can upload, change and delete files in its library.
- Keep it on your home network, or put it behind a reverse proxy with HTTPS so the password isn't sent in plain text.
- Uploads take up disk space. Lower `MAX_UPLOAD_MB` if you share it with people you don't fully trust.
