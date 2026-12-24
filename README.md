# Carto

Carto is a terminal-based AI agent for one person working on one project. The project and the harness around it are called Cartographer; Carto is the agent within the harness. You give it a task in plain language; it can explore files, run commands, make changes, and keep notes about the work. Its workspace lets you see and manage what the model is working with instead of letting a conversation grow indefinitely.

Carto needs a model to talk to. It does not download or run a model for you. This build supports local models, from one or more keyless `llama-swap` servers (or compatible llama.cpp `llama-server` endpoints), and `anthropic` for Claude models through the Anthropic API. Other providers are not wired in.

## Install

You need Git, Node.js **26.13.1 or later** with SQLite 3.54.1 or later (Node brings its own; on Termux it is the `libsqlite` package), npm, and a running model server with a model available. For llama-swap setup, see [llama-swap](https://github.com/mostlygeek/llama-swap).

```sh
git clone https://github.com/OracleToes/cartographer.git
cd cartographer
./install.sh
export PATH="$HOME/.carto/bin:$PATH"
hash -r
```

The installer builds Carto and installs it into `~/.carto`. Add the `export PATH=...` line to your shell's startup file to keep the command available in new terminals. To update, pull changes in the checkout and run `./install.sh` again. The installer replaces its installed program files but keeps `config.json`. It also replaces the skills Carto ships with in `~/.carto/skills/`; skills you added under other names are kept.

When this version first opens a project, it upgrades the saved session in the project's `.brain/`. A Carto installed on or before 21 December 2026 may not be able to open that session afterwards. If you might need to go back to one, close Carto and copy `.brain/` before you update.

## Start a project

Start your model server, then open a terminal in the project you want Carto to work on:

```sh
cd /path/to/your/project
carto --model llama-swap/YourModel --endpoint http://localhost:8888/v1
```

Replace `YourModel` with the exact model ID served by your server and the URL with its OpenAI-compatible `/v1` address. On first use, Carto saves these settings to `~/.carto/config.json`; after that, run `carto` from a project directory. Use `--root /path/to/project` to select a project without changing directories.

### Using more than one local server

`llamaSwapEndpoint` is the server behind the name `llama-swap`. To use other servers as well, for example on another computer, name them in `localProviders` in `~/.carto/config.json`:

```json
{
  "version": 1,
  "model": "desktop/YourModel",
  "llamaSwapEndpoint": "http://localhost:8888/v1",
  "localProviders": {
    "desktop": { "endpoint": "http://desktop:8888/v1" },
    "laptop": { "endpoint": "http://laptop:8888/v1", "contextWindow": 32000 }
  }
}
```

The models of every server are in the model picker (**Ctrl+L**) and in `/model`, as `desktop/YourModel`. A name is lower-case letters, digits, `-` and `_`. Each server can have its own `contextWindow` and `visionModels`; the top-level ones are for `llama-swap` only. A server that does not list its models within 5 seconds is skipped, and the picker says so. `--endpoint` and `--context-window` apply to the server of the model that the run starts on.

Carto sends no key and does not encrypt. Reach another computer over a private network such as Tailscale, not over the open internet.

### Using Claude through the Anthropic API

Set your API key in the environment, then choose an `anthropic/` model. No endpoint is needed:

```sh
export ANTHROPIC_API_KEY=sk-ant-...
carto --model anthropic/claude-sonnet-5-5 --context-window 200000
```

Carto never writes the key to `config.json`; it is read from `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) on every run. Model IDs, windows and limits come from the `@earendil-works/pi-ai` catalog, and **Ctrl+L** lists them. For Anthropic models `--context-window` can only lower the model's window, never raise it. Many Claude models accept 1M tokens, so a pin is the way to have Carto collapse before a context gets that large, and that expensive.

A run lists the models of both providers, in the model picker (**Ctrl+L**) and in `/model`, and you can switch between them. llama-swap models are listed when the config has `llamaSwapEndpoint`. Anthropic models are listed when the environment holds a key, or when the run starts on an `anthropic/` model.

Each provider has its own window pin in `~/.carto/config.json`: `contextWindow` for llama-swap models and `anthropicContextWindow` for Anthropic models. When `anthropicContextWindow` is not set, `contextWindow` is also the Anthropic pin; set `"anthropicContextWindow": 0` for no Anthropic pin. `--context-window` pins the provider of the model the run starts on, and leaves the other provider's pin as the config has it.

Once the config exists, command-line overrides apply only to that run. Edit `~/.carto/config.json` to change the saved endpoint or other settings; the model picker saves model changes. Set `CARTO_HOME` to use a different configuration and installation directory. Run `carto --help` for all options. Carto normally uses the context size reported by the server; `--context-window N` overrides it, so only set it to a size your server actually supports.

## Use the workspace

Type a request and press **Enter**. For example: “Explain how this project is organized,” or “Fix the failing test and tell me what changed.” Carto can continue working through multiple steps and reports to you through Chat. Its internal reasoning and tool activity are separate from its replies.

| Key | Action |
| --- | --- |
| **F1** | Show available shortcuts; the footer shows actions for the current view. |
| **Ctrl+P** | Open the searchable command palette. |
| **Ctrl+O**, then a letter | Jump to Transcript, Jobs, Atlas, Ledger, Tree, or Context. |
| **Ctrl+G** | Open the prompt or selected item in `$VISUAL`, then `$EDITOR` (default `vi`). |
| **Ctrl+X** | Stop the current run. **Ctrl+V** pauses or resumes its stream. |
| **Ctrl+T** | Switch between the workspace and Archive. |
| **Ctrl+L** | Choose a model. |
| **Ctrl+C** | Clear the prompt; press twice with an empty prompt to exit. |

The **Tree** is a file browser. `enter` opens a folder in place, or moves the keys into a file's text; `h` or `esc` goes back. `/` searches the paths of the whole project. `e` opens the file in your editor, `p` pins it, `y` copies its path, `i` shows the files git ignores, and `d` deletes when you press it again a moment later: to the trash through `gio`, or for good where there is no trash, which Carto says before the second press. A deleted file's pin goes with it.

**Jobs** shows running processes; **Context** shows what the model reads: `/` filters it, `s` puts the largest entries first, `[` and `]` jump between its sections, and on a wide screen `enter` opens the selected entry in a pane of its own. In the relevant views, `p` pins an eligible item, `a` marks a record for archive, `d` marks it for deletion, and `u` withdraws a mark. The footer and F1 explain the keys available at your current selection.

For a line-based interface, run `carto --headless` (also selected automatically when stdin is not a terminal). Use `/help` there for commands such as `/model`, `/mode`, `/collapse`, and `/quit`. While the agent works, `/steer <message>` reaches it at its next step and `/pause` holds it; every other line waits until the run has ended, and Carto says so. `/waiting` lists the lines that wait, `/waiting drop <number>` takes one back, and `/waiting steer <number>` sends one now.

## How it works

Think of the **Brain** as Carto's persistent project notebook. It contains **Atlas** notes and linked tasks, **Ledger** goals and progress, and **Chat** messages. Both you and the agent can work with these records. They survive restarts.

The model also has a temporary **context**: the information it can see while working, including tool results and other activity. A **collapse** starts a fresh context from the Brain and pinned material, rather than carrying every old detail forward. Carto can request or perform a collapse when needed; you can also do it yourself. Pinned files are read again when the context is rebuilt.

Unpinned temporary material is swept into the **Archive**, which only you can inspect. Unpinned archive items are permanently removed at the next collapse; pin an item to keep it, or restore it to bring it back. Deleting is separate from archiving and is permanent.

## Your files and safety

Project memory, the archive, and session data live in the project's `.brain/` directory. Carto creates an ignore rule there for Git, but already-tracked files or forced additions can still be committed. This data can contain sensitive conversation and file content; back it up and protect it accordingly. Model requests go to the server you configured, or to the Anthropic API for `anthropic/` models.

Carto starts in **edit** mode and can run shell commands without an approval prompt. A bash call waits 10 seconds by default (`"bashTimeoutSeconds"` in `~/.carto/config.json`). The agent can ask for a longer wait, up to 600 seconds (`"bashMaxWaitSeconds"`), or wait until the output contains a text or the process ends; a steering message from you ends such a long wait at once. A command still running at the wait is not killed: it becomes a job (`J1`, `J2`, …) that the agent can read and type into, shown in the jobs view. While a job runs, the agent is reminded every 5 minutes (`"jobReminderMinutes"`). When the agent collapses, the new head (its Brain and pinned files) must start at least 10 points under the collapse warning (`"collapseWarningPercent"`, default 75, so the limit is 65%; never below 20%), or the collapse is refused and the agent is told what takes the space. When the new head would start above that limit, the state tells the agent which large pins to leave out of `keep` first instead of telling it to collapse. Your own collapse is never refused. You can switch to read-only and adjust file scope from the command palette (or `/mode` in headless mode). **Neither setting is a sandbox:** the shell can still modify files and access paths outside the project. Use Carto only with a model and environment you trust, and use version control or backups for your project.

To start a project session over, use `/wipe` or the workspace palette and confirm. This permanently removes that project's entire `.brain/`, including its Brain, archive, sessions, and settings; it does not delete project files or global configuration.

For the detailed design and behavior, see [SPEC.md](SPEC.md). Carto is licensed under [GPL-3.0](LICENSE).
