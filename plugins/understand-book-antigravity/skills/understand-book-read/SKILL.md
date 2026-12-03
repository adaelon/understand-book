---
name: understand-book-read
description: Start the Understand Book local reader server in Antigravity so one localhost process serves both the packaged Vue SPA and REST API for a built book workspace.
---

# understand-book-read

Start the read-time product for a built book directory (`base.json` / release directory). One `server` process serves both the packaged SPA and `/api/*` endpoints on the same localhost port.

## Usage

From the `understand-book` source repository:

```powershell
pnpm -C packages/web build
cargo run -p server -- "<book-dir>"
```

When launching as a long-running background server in Antigravity, pass `IsDaemon: true` and `WaitMsBeforeAsync: 5000` to `run_command`, then share the printed `http://127.0.0.1:8787` URL with the user.

## Environment Overrides

- `UNDERSTAND_BOOK_DIR`: book directory when `<book-dir>` is omitted on the command line.
- `UNDERSTAND_BOOK_ADDR`: custom `host:port` bind address (default `127.0.0.1:8787`).
- `UNDERSTAND_BOOK_WEB_DIST`: custom packaged frontend `dist` directory.

## Notes

- Missing `.env` model credentials only disables `book.query` and live agent turns (`PROVIDER_ERROR`); reading, navigation, highlighting, and notes still work offline.
- If the target directory has not been built yet, build it first with `understand-book-build`.
