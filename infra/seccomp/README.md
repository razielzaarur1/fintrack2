`chromium.json` is Docker's default seccomp profile (github.com/moby/profiles, seccomp/default.json, Apache-2.0)
with one rule added at the end: `clone`, `clone3`, `unshare`, `setns` and `chroot` are allowed without a capability,
so Chromium can build its own sandbox (namespaces + chroot) inside a container that has no capabilities at all.
Only the two containers that run Chromium (scraper, linkreader) use it.
