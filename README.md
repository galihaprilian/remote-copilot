# Remote Copilot

Mobile-first web app that proxies GitHub Copilot CLI for the current folder, with session switching plus file browsing and preview.

## What it does

- Runs against the folder where you start it, similar to launching Copilot CLI inside that workspace.
- Uses the local `copilot` CLI for chat execution, including reusable session IDs.
- Persists chat sessions in `.remote-copilot/` inside the served folder.
- Provides folder browsing and file preview with syntax highlighting, Markdown rendering, and image preview.
- Uses a mobile-first UI where `Chat`, `Browse`, and `Preview` switch as separate views on smaller screens.

## Requirements

- Node.js 18+
- GitHub Copilot CLI installed and authenticated

Check the CLI first:

```bash
copilot --help
copilot login
```

## Install

```bash
npm install
```

Optional global install:

```bash
npm install -g .
```

## Run

From the folder you want Copilot to work on:

```bash
node /path/to/remote-copilot/server.js
```

Or after global install:

```bash
cd /path/to/target-folder
remote-copilot
```

Then open:

```bash
http://localhost:3000
```

## Options

| Env variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `COPILOT_BIN` | `copilot` | Override Copilot CLI executable |

## Notes

- Chat requests run with automatic tool approval so the web UI behaves like a hands-off Copilot agent session.
- File access is scoped to the folder where the server is started.
- Internal session storage under `.remote-copilot/` is hidden from the browser tree.