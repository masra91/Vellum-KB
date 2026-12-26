# Vellum

Vellum turns a folder of Markdown notes into a searchable, connected library.
The Electron desktop app lets you capture material, review suggested connections
and ask questions with citations back to your sources. Your files stay editable
in Obsidian or any text editor. Git tracks changes in the library folder.

## Run the desktop app from source

Install Node.js 22 with npm, Git and the GitHub Copilot CLI. Make sure `git`
and `copilot` are on your PATH. Start `copilot` in a terminal and sign in with
a GitHub account that has Copilot access. AI features use that account and may
send relevant library content to Copilot.

From the repository root, run

```sh
cd app
npm ci
npm start
```

On first launch, choose an empty folder **outside this checkout** for a test
library. Capture a note, then try Ask once Vellum has processed it. Back up
existing notes before trying a pre-release with your own Obsidian vault.

## Unsigned builds

The desktop release candidate is intended for testing. The macOS build is
unsigned and unnotarized, and the Windows installer is unsigned. Gatekeeper
or SmartScreen may warn or block installation. Use only builds you trust.
If installation is blocked, run from source or wait for a signed build.

## Repository

- [app/](app/) contains the desktop app, tests and release scripts.
- [specs/](specs/) documents product, architecture and design decisions.
- [brand/](brand/) contains the visual guidelines and assets.

See the [changelog](CHANGELOG.md) and [MIT license](LICENSE).
