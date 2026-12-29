# vibe

The `vibe` command and the coding-agent skill for [vibe-coded.ai](https://vibe-coded.ai): data stores your AI reads and writes through MCP tools, and static and Vue web apps.

This repository is the source of the installed skill. Each release is tagged with its version, and the zip the installer downloads is byte-identical to the one built from that tag.

## Install

```sh
curl -fsSL https://vibe-coded.ai/install.sh | sh
```

`install.sh` needs `curl`, `unzip`, `bash` and `jq`. It unpacks `https://vibe-coded.ai/vibe-coded-ai-skill.zip` to `~/.claude/skills/vibe-coded-ai/`, links `vibe` into `~/.local/bin` (or `~/bin` when that is on your `PATH`) and the skill into `~/.agents/skills/`, and never edits your shell profile. Manual install: [the CLI docs](https://vibe-coded.ai/docs/cli).

## Contents

| Path | Content |
|------|------------|
| `SKILL.md` | The skill your coding agent reads |
| `bin/vibe` | The CLI (bash) |
| `runtime/` | The local dev server and the helpers it uses (Node) |
| `references/` | Details the skill points the agent at |
| `install.sh` | The installer |

Templates come from the platform: `vibe templates` lists them.

## Use

```sh
vibe login
vibe --help
```

Then prompt your coding agent. Guide: [Build your first vibe](https://vibe-coded.ai/docs/quickstart).

## Tests

```sh
cd runtime && node --test
```

## License

MIT. See `LICENSE`.
