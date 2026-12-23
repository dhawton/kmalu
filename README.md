<p align="center"><img src="assets/logo.svg" alt="kmalu" width="200"></p>

# kmalu

A harness for orchestrator and worker agents. kmalu runs its own agent loop and talks to models through the
coding CLIs you are already logged in to (Codex, Claude Code, opencode), with fallback between models.

Early work: see `docs/spike/` for the backend tests.

License: MIT.

## Config

kmalu is a general engine. Each workspace repo holds a `kmalu.toml` (profile, projects, providers, model
overrides, guards, own tools); `examples/kmalu.toml` shows every field with made-up names. The default model
roster and the fallback chain per work type are in `defaults/models.toml`.

```sh
bun src/cli.ts check ~/work/example           # validate a workspace; print what each chain resolves to per project
bun src/cli.ts route opencode-go ~/work/example   # or: route openrouter (after adding credits)
```

kmalu keeps its state and logs in `<workspace>/.kmalu/`. Add that folder to the workspace's `.gitignore`.
