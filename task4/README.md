# Task 4

```
python3 task4/run_task4.py --dataset ../yzz0229-VSCODE-DATA --jobs 4
```

This writes results/task4_results.csv with one row for every TypeScript file in the runnable repos.

## Method

Based on the fast-check race condition tutorial:
https://fast-check.dev/docs/tutorials/detect-race-conditions/wrapping-up/

In the tutorial the async function the code depends on is wrapped with the scheduler, so fast-check
decides when each call finishes. Then the test checks the result is still right when calls overlap.
For VS Code extensions the async thing they depend on is the VS Code API, so every await on it goes
through fc.scheduler().

Extensions can get the same event twice before the first one is done (like two "document changed"
events). A race can happen when an async function reads something shared, waits on an await, and then
writes it based on the old value.

race_test.js does this for each file:
1. Finds async functions that read a shared variable (a this.x field or a module level let) before an await and write it after. A write inside a method called with await this.method() counts too.
2. Calls each of those twice at the same time with the same input and lets fast-check try different orders. Then it compares that to running the two calls one after the other.

It reports a race if one of these only happens when the calls overlap:
- one of them crashes
- they never finish
- the final state (the object's fields and module variables) is different

Like task 3, vscode is replaced with a fake object and the code can't write files or run commands. Awaiting the fake normally finishes right away in the same order every time, so here it waits for fast-check's scheduler instead.

It runs on the same built repos as task 3 (~/vscode-ext-work/repos), so installed packages are real
and only missing ones are faked. Some races only show up when a package is faked. For example
restartServer in microsoft-vscode-autopep8 is found on the dataset copy (no node_modules) but not on
the built repo, where its real packages are used.

## CSV columns
They are the same as the projects description: 

- FilePath: path of the file in the dataset
- Found: Y if a race condition was confirmed in the file, N if not
- Location: line number of the write that races, or of the await this.method() call. NA if none
  If more than one race is found in a file the lines are separated by `;`
- ObservedConsequence: crash, hang or different state, with the values. NA if none

## Results

From the full run (100 runs per function):
- 12271 TypeScript files in 199 repos
- 348 candidate functions from the static pass
- 7 races confirmed in 6 files
- 13 files timed out (300 s) and are marked N

I checked every Y row against the source:

| File | Function | What happens when calls overlap | Real? |
|---|---|---|---|
| Marus-cortex-debug/src/backend/disasm.ts | GdbDisassembler.getMemoryRegions | both pass the `if (this.memoryRegions)` check before the await, so "info mem" runs twice and memoryRegions is reset while the other call fills it | yes |
| microsoft-vscode-cmake-tools/.github/actions/api/octokit.ts | OctoKitIssue.getIssue, getClosingInfo | the issue isn't cached yet so both calls send the same request (numRequests goes up twice) | yes |
| Microsoft-vscode-mssql/.../hybridDataProvider.ts | HybridDataProvider.initializeCacheIfNeeded | both see `_dataCached` false, load the data and push it, so the data is added twice | yes |
| nrwl-nx-console/.../daemon-watcher.ts | DaemonWatcher.initWatcher | both clear disposables before the awaits and then both register a file watcher | yes |
| vscode-shellcheck-vscode-shellcheck/src/linter.ts | ShellCheckProvider.getSettings | both see no settings yet and run updateConfiguration, so the shellcheck version check runs twice | yes |
| microsoft-vscode-docker/src/telemetry/ActivityMeasurementService.ts | ActivityMeasurementService.recordActivity | only lastSession (Date.now()) is different. The counts are the same and AsyncLazy already stops double counting | no, false positive |

So 6 real races in 5 files and 1 false positive.

In the consequence column fake vscode objects print as nothing. So `[,]` is an array with two fakes and
`[]` is one fake (or empty). For example the nx-console row means two watchers are kept instead of one.

## Limits

- N means no race was confirmed, not that the file has none. Only functions the static pass picks are tested.
- The fake vscode can't build every object's state, so some calls fail early and the race is never reached.
- Values that change every run (like Date.now()) are skipped when the two plain runs differ, but if they land on the same millisecond they can still show up, like the docker row.
- Concolic testing isn't used, inputs only come from fast-check.
