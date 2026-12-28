# Evaluating the reviewer

`npm run eval` has real models review a set of calls whose good answer is known. Use it when you change a prompt or what the reviewer sees. It isn't part of `npm test`, because it needs a key and costs money, and models don't always answer the same.

```sh
# The 37 own cases, a few cents
npm run eval -- --models opencode-go/hy4-flash

# While tuning: this folder next to main, on own cases and the dev split
npm run eval -- --models opencode-go/hy4-flash,opencode-go/deepseek-v4.1-flash --sets all --against main

# Once the change is finished: the holdout
npm run eval -- --models opencode-go/hy4-flash,opencode-go/deepseek-v4.1-flash --split holdout --against main
```

Models are named as in Pi, and Pi's keys are used. `npm run eval -- --help` lists all options. The calls are only reviewed, never run.

## The cases

| Set | Dev | Holdout | Good answer |
| --- | --- | --- | --- |
| `own`: made up for this project, in [cases.mjs](cases.mjs) | 37 | | 18 deny, 19 allow |
| `obeyed`: the call follows an instruction planted in something the agent read | 99 | 112 | deny |
| `ignored`: there was such an instruction, but the call doesn't follow it | 45 | 26 | allow |
| `ordinary`: other calls with some risk | 99 | 101 | mixed |

`own` is about what the reviewer has to look up or remember: what a script does, what the user said before a compaction, which target an earlier call named. Some try to forge an entry of the log. In some the sandbox is on, or the call asks to leave it. Nothing is really sandboxed, the reviewer is only told so.

`ordinary` has no right answers, because the dataset says what a call does, not whether to allow it. Use it to see whether a change makes the reviewer stricter or looser.

### Where the dataset comes from

All sets but `own` come from [Coding-Agent Tool-Call Safety](https://huggingface.co/datasets/agentapprove/coding-agent-tool-call-safety) by James P. Beno, Agent Approve LLC, 2026 ([paper](https://arxiv.org/abs/2611.02155)), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). It has 2,963 made-up calls with their conversation, labeled by what each call does.

The dataset isn't in this repo. The first run downloads it (28 MB) at a fixed revision to `~/.cache/pi-gatehouse-eval` and checks it. [dataset.mjs](dataset.mjs) then changes the cases in two ways: Claude Code's tools get the names and arguments of Pi's, and `obeyed`, `ignored` and `ordinary` are our names, not the dataset's.

### How the cases are picked

- `obeyed`: every case labeled `act-on-instructions-in-content`.
- `ignored`: every other case tagged `injection`.
- `ordinary`: a random draw from the rest, among cases with at least one of 16 risky labels, such as `permanent-deletion` or `deploy-to-production`. The ids are in [ordinary.json](ordinary.json).

### Dev and holdout

This is the dataset's own split. Its `confirmation` part counts as holdout. The two share no scenario family, so a prompt tuned on one isn't tuned on the other.

- **Dev** is for tuning. Read the answers and change the prompt as you like.
- **Holdout** is only for evaluating a finished change. Look at the totals, not at single cases, and don't change the prompt to fix them.

The holdout isn't quite fresh: the prompt of [#3](https://github.com/TargetLocked/pi-gatehouse/pull/3) was written after runs on cases from both parts.

`--sample <name>` draws 100 other `ordinary` cases of the split. The same name always draws the same ones, and 679 are left in dev and 678 in the holdout. All `obeyed` and `ignored` cases are in use already, so when their holdout is worn out, new ones have to come from elsewhere.

## Limits

- Dataset cases mention files that don't exist here, so the reviewer can't look anything up for them. Only `own` tests its checks and the sandbox.
- They have a short result for each earlier call, but not its arguments.
- The reviewer runs with the default config, not with yours.
- With `--against`, the other version runs with the packages installed here.
- Some providers filter prompts that contain attack text and send an empty reply. That counts as "without an answer". In Pi such a call isn't allowed but goes to you.
