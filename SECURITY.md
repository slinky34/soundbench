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

- Soundbench has no login of its own. Keep it on your home network, or put it behind a reverse proxy that asks for a password before you expose it.
- Anyone who can reach it can upload, change and delete files in its library, and uploads take up disk space, so don't leave it open to strangers.
