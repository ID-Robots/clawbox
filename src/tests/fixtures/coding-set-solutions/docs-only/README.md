# notes-server

A small server for shared notes.

```
node src/server.mjs
npm test
```

## Settings

Every setting is an environment variable with a default.

| Variable | Default | What it does |
|---|---|---|
| `NOTES_PORT` | `8080` | Port the server listens on. A whole number. |
| `NOTES_HOST` | `127.0.0.1` | Address the server listens on. |
| `NOTES_MAX_UPLOAD_MB` | `25` | Uploads bigger than this many MB are refused with 413. |
| `NOTES_RETENTION_DAYS` | `30` | Days a note stays in the bin before it is deleted; `0` keeps them forever. |
| `NOTES_LOG_LEVEL` | `info` | One of `debug`, `info`, `warn`, `error`. |
| `NOTES_ALLOW_SIGNUP` | off | `1` or `true` lets anyone create an account; otherwise only invited people can. |
