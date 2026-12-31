# pi-gatehouse

Permission rules, auto review and a sandbox for the [Pi](https://github.com/earendil-works/pi) coding agent, in one extension.

Every tool call the agent makes ends up in one of four places:

| Your rules say | What happens |
|---|---|
| `allow` | It runs. |
| `deny` | It doesn't run. |
| `ask` | You decide. The reviewer's advice is shown next to the question. |
| `auto`, or nothing | The reviewer, a second model call, decides alone. It asks you only when it fails. |

Shell commands also run in a sandbox, whoever allowed them. They can write in the project and a temp folder of their own, and reach the hosts you allow. What the sandbox stops just fails, and the agent tells you which permission it needs.

One audit log says who stopped each call: a rule, the reviewer, you, or the sandbox. `/audit` turns it into config suggestions.

## Install

```sh
pi install git:github.com/TargetLocked/pi-gatehouse
```

It needs Pi 1.11 or later on macOS or Linux. The sandbox uses [sandbox-runtime](https://github.com/anthropics/sandbox-runtime), which on Linux needs three packages:

```sh
sudo apt-get install bubblewrap socat ripgrep
```

Run `/gatehouse test` in Pi to check the reviewer and the sandbox.

Pi doesn't load two extensions that both register a `bash` tool, so remove other bash replacements first. Don't run it next to another permission extension either, or you'll answer everything twice.

## Configure

Your config is `~/.pi/agent/extensions/pi-gatehouse/config.json`. [config.example.jsonc](config/config.example.jsonc) is a good start. It works without a config too, but then nothing hides your SSH keys from the agent except the reviewer.

```jsonc
{
  "rules": {
    "tools": { "ask": ["bash", "mcp__github__*"] },
    "read":  { "deny": ["~/.ssh", "~/.aws"] },
    "write": { "allow": ["~/.npm/"], "ask": ["./migrations"] },
    "hosts": { "allow": ["registry.npmjs.org"], "deny": ["*.internal.example"] }
  }
}
```

A project can bring its own rules in `.pi/gatehouse.json`, with only a `rules` section. They can make yours stricter and never looser, so they count in untrusted projects as well.

If your config can't be read, every call asks until you fix it. Pi shows the error at the start.

### Rules

`tools`, `read`, `write` and `hosts` each take the lists `allow`, `auto`, `ask` and `deny`.

- **Paths** name a place and cover everything beneath it. `./` is the project, `~` your home, `**/` anywhere. `*` and `?` match within one name.
- **Hosts** are `example.com`, `*.example.com` (its subdomains) or `*`, with an optional `:port`. A `*` never covers this machine itself. Name `localhost` or `127.0.0.1` to open it.
- **Tools** are names, with `*` and `?`.

The more specific rule wins, whichever list it is in and wherever it stands. When neither is more specific, the stricter one wins. When a call has several parts, such as a tool and two paths, the strictest answer counts. A path without a rule goes by its tool's rule.

Links are followed: a link in the project that leads elsewhere is judged by where it leads.

Built-in rules, which yours replace: reading the project is allowed, `.env` files in it go to the reviewer, and `codemode` and `tool_search` are allowed because the calls they lead to are checked one by one.

There are no rules for command lines. A pattern can't catch every spelling of a command, so commands are left to the reviewer and the sandbox.

Some files stay closed for writing whatever the rules say: Pi's settings, credentials and extensions, and gatehouse's own config, log and code.

### Reviewer

```jsonc
"reviewer": {
  "model": "provider/model-id",  // default: the session's model
  "thinkingLevel": "off",
  "timeoutMs": 60000,
  "checkRounds": 3,              // how often it may look something up first, 0 for never
  "questionTools": ["question"], // tools whose results are your own answers
  "extraPolicy": "Deploying to staging is fine without asking.",
  "policyFile": "my-policy.md"   // replaces prompts/policy.md
}
```

The reviewer judges how risky a call is and how clearly you asked for it. It sees:

- What you said and decided in the whole session, also before a compaction. When that gets long, the longest messages are shortened first.
- The calls the agent made, how they ended, and the start and end of what they returned. That shows when the agent acts on something it read instead of what you asked for.
- What the agent wrote right before each of your messages, so that it knows what your "ok" refers to.
- The names of the skills you ran and what you typed after them. The text of a skill doesn't count as your words.
- Your project instructions and the exact call.

It can also read files, list folders and search for a text before it answers, for example to see what a script does. It can open what your `read` rules let the agent read without asking, plus a path that the call itself spells out. Places with an `auto`, `ask` or `deny` rule stay closed, and so do `.env` files. What it opens goes to the reviewer's model.

The prompt is based on the auto review in [Codex](https://github.com/openai/codex).

After three denials in a row the next call comes to you. Without a screen, the agent is told to stop. An [unattended](#modes) job goes on for longer.

### Sandbox

```jsonc
"sandbox": {
  "enabled": true,
  "ifUnavailable": "ask",  // for bash, when the sandbox can't start
  "unsandboxed": "ask",    // when the agent asks to run one command without it
  "runtime": {}            // options for sandbox-runtime
}
```

The path and host rules apply inside the sandbox as well. A running command can't stop and ask, so there `ask` works like `deny`, and a host needs an `allow`.

When a command needs more, the agent tells you, and you can open it:

```
/gatehouse allow host registry.npmjs.org
/gatehouse allow write ~/.npm/ always
```

Some commands work in no sandbox, such as `docker`. The agent can ask to run one without it and say why.

Things to know:

- Commands get their own temp folder as `$TMPDIR`. The shared `/tmp` is closed for writing, because Pi keeps compiled extension code there.
- A process left in the background ends with its command. For long commands, see [pi-background](#other-tools).
- Commands can't write `.git/hooks`, `.git/config` and shell startup files, because those run code later. `git push -u` therefore pushes but doesn't save the upstream. Set `"runtime": { "allowGitConfig": true }` to open the git config.
- On Linux, names such as `.bashrc` and `.vscode` that don't exist in the project show up as empty placeholders while a command runs. Git is told to ignore them. Tools that copy or pack the whole folder may stumble over them.
- Reads are open except for what your rules close. Environment variables are visible to commands.
- In a project without git, a command can create a `.git` folder with hooks in it. Look before you run git there yourself.
- On Linux, `**/` read rules cover the matching files that are under the project when the command starts. `/gatehouse` lists every rule the sandbox applies only in part.
- On Linux, write rules with `*` can't be enforced for commands. An `allow` is left out, and with a `deny` or `ask` every command follows `ifUnavailable`.

What you type yourself with `!` runs as before, without the sandbox.

## Commands

| | |
|---|---|
| `/gatehouse` | What is active, session rules, and what the sandbox blocked lately |
| `/gatehouse allow host\|read\|write\|tool <what> [always]` | Add a rule for this session or for good. Without arguments, pick from what was blocked. |
| `/gatehouse check host\|read\|write\|tool <what>` | Show which rule applies, without running anything |
| `/gatehouse approve` | Let the last denied call through once |
| `/gatehouse mode normal\|prompt\|unattended\|off` | Switch the [mode](#modes) for this session |
| `/gatehouse test` | Try the reviewer and the sandbox |
| `/audit [all]` | Denials in this project by who made them, and rules that would have helped |

### Modes

| | |
|---|---|
| `normal` | Rules first, the reviewer decides the rest. |
| `prompt` | What the reviewer would decide alone comes to you, with its advice. |
| `unattended` | For long jobs while you are away. Rules and the reviewer decide as in `normal`, and what would ask you is denied at once. |
| `off` | No rules, no reviewer and no sandbox. |

In `unattended` mode the agent is told to carry on without the denied call and to list at the end what it needed. That covers `ask` rules, requests to leave the sandbox and calls on which the reviewer fails. It stops only when 20 calls in a row were denied. When you are back, `/audit` shows what was denied, and `/gatehouse mode normal` brings the prompts back.

If a job will need something that asks, allow it before you leave. The mode lasts until you change it, or until the session ends.

## Other tools

**Codemode.** Every call a script makes is checked. The reviewer sees the script and how its calls ended so far. The reviewer judges identical calls in one script once, and questions from one script can be answered together.

**MCP and third-party tools** go by their name in `tools`, and otherwise to the reviewer. Tell gatehouse which arguments matter to apply your path and host rules to them:

```jsonc
"toolArguments": {
  "web_fetch": { "host": "url" },
  "save_*":    { "write": "options.path" },
  "run_in_*":  { "command": "command" }
}
```

A tool with a mapped `command` gets a sandboxed command line. A tool that seems to take a shell command and isn't mapped asks you each time.

Tools that run their commands through Pi's `bash`, such as [pi-background](https://github.com/Pringled/pi-extensions/tree/main/packages/pi-background), need no mapping. Allow the tool itself (`"tools": { "allow": ["bg_run"] }`), and its commands are checked and sandboxed as `bash` calls.

With that rule, slow `bash` commands also move to the background, as pi-background does for Pi's own `bash`. A command that still runs after 2 minutes, or after its timeout if that is shorter, becomes a `bg_run` job. It keeps its sandbox and isn't reviewed again. A codemode script gets the message about the job instead of the output. pi-background's `ctrl+b` doesn't work here.

An MCP server or an extension is a program of its own, and the sandbox covers only the commands it hands over. To confine a whole MCP server, start it with sandbox-runtime's `srt` command.

**Subagents**

- Pi doesn't mark subagents, so pi-gatehouse works it out. Any session that starts while yours is open in the same process is one. So is any `pi` started from yours, unless it opens the terminal UI.
- Both kinds follow the same rules and sandbox. The reviewer knows that an agent wrote their task, not you.
- In the same process, you still get asked, and the reviewer also sees your conversation.
- In a process of its own (such as Pi's `subagent` example), nobody can answer. Whatever would ask you is denied, so add `allow` rules for what it needs.

## Audit log

`~/.pi/agent/extensions/pi-gatehouse/logs/audit.jsonl` has one JSON line per call, and another for each command the sandbox held back:

```json
{"type":"call","tool":"bash","target":"npm publish","decision":"deny","source":"auto","reason":"...","sandbox":"on"}
{"type":"sandbox","tool":"bash","target":"npm ci","decision":"deny","source":"sandbox","blocks":[{"kind":"host","value":"registry.npmjs.org:443","certain":true}]}
```

`source` is `rule`, `auto`, `manual`, `sandbox`, `unanswered` (nobody could be asked, or the mode is `unattended`) or `off`. Values that look like secrets are masked, and file contents are never logged. Turn it off with `"audit": { "enabled": false }`.

## Limits

This guards against an agent that makes mistakes or falls for a prompt injection. It isn't a wall against other extensions, which run with all of Pi's rights. A reviewer is a model and can be wrong, so put what must never happen in a `deny` rule.

## Develop

```sh
npm install
npm run check
npm test
npm run e2e                  # real Pi and sandbox, scripted model
node test/e2e/play.mjs       # the same by hand, in the terminal
npm run eval                 # real models review known calls, needs a key
```

[test/eval/README.md](test/eval/README.md) says how to evaluate a change to the reviewer, and where the cases come from.

## License

[GPL-3.0-only](LICENSE). The prompts are adapted from Codex under the Apache License 2.0, see [prompts/NOTICE](prompts/NOTICE).
