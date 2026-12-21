# o-synced for Obsidian

Simple, opinionated sync between your devices through **your own o-synced server**.

- **The server is the single source of truth.** Every file has a linear revision history.
- **No conflict files.** Edits on different lines merge automatically (line-based, never
  character by character). Edits on the same lines stay in the same note as a clearly
  marked conflict callout, with both versions complete.
- **Two devices that create the same note** get both texts one after the other, never mixed.
- **Live:** changes arrive within a few seconds (WebSocket), with a fallback poll every 30 s.
- **Pairing without tokens:** click “Connect”, approve the device in your browser
  (OAuth 2.0 Device Authorization Grant, RFC 8628).
- Works on desktop and mobile. English and German.

## Requirements

You need an **o-synced server**. This plugin does nothing on its own.

- **Server:** [edv-bartl/o-synced-server](https://github.com/edv-bartl/o-synced-server): Rust,
  single binary or Docker image `ghcr.io/edv-bartl/o-synced-server`, with a web interface for
  browsing notes, history and devices.
- **Daemon** for folders without Obsidian (e.g. an AI agent's working copy on a Linux box):
  `osyncedd`, in the same repository. Install with
  ```sh
  curl -fsSL https://raw.githubusercontent.com/edv-bartl/o-synced-server/main/scripts/install-osyncedd.sh \
    | sh -s -- --server https://sync.example.com --dir ~/Notes --vault main
  ```
- Setting up a phone: the server's web interface offers a ready-made **starter vault** with
  this plugin pre-installed (Devices → Download starter vault).

## Network use

This plugin talks **only to the o-synced server URL you enter** in its settings:

- it uploads and downloads the files of your vault (except anything in a folder or file
  whose name starts with `.`, e.g. `.obsidian`, `.trash`);
- it keeps a WebSocket connection open to be notified about changes.

Because it syncs the whole vault, it **reads every file in the vault** (it lists all files to
find changes, and reads a file's content to upload it). Nothing else.

No telemetry, no third-party services. The device token is stored in the plugin's data in
your vault's config folder.

## Setup

1. Install and enable the plugin.
2. Settings → o-synced: enter your server URL, then **Connect**.
3. Your browser opens the approval page of your server. Sign in, check that the code matches
   the one shown in Obsidian, click **Allow**, switch back to Obsidian.

The first sync downloads (or uploads) everything; progress is shown in the status bar.
Click the status bar entry to see recent activity.

## Conflicts

A conflict looks like this in the note:

```
> [!conflict] laptop · 2026-12-21 14:02
Server is down since Monday
> [!conflict] phone · 2026-12-21 14:03
Server was restarted, running again
> [!conflict] end
```

Resolve it by editing the text, or with the commands
**Conflict: keep the block under the cursor** and
**Conflict: keep all blocks (only remove the markers)**.

## Development

```sh
npm install --ignore-scripts
npm run build      # type check + bundle to main.js
```

Texts live in `src/i18n.ts` (English default, German); adding a language means adding one
more table there.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT) at your option.

## Releasing

1. Bump `version` in `manifest.json` and `package.json`, add it to `versions.json`
   (`"<version>": "<minAppVersion>"`).
2. Commit, then tag with exactly that version (no `v`) and push the tag:
   `git tag 0.3.0 && git push origin 0.3.0`.
3. GitHub Actions builds and attaches `main.js`, `manifest.json` and `styles.css` to the release.
