# Task 3

```
python3 task3/run_task3.py --dataset ../yzz0229-VSCODE-DATA --jobs 4
```

This writes results/task3_results.csv. It takes about an hour.

## How it works

run_task3.py goes through every .ts and .tsx file in the runnable repos from task 2 and runs
fc_test.js on each one. It skips .d.ts files and build output. The repos' own test files are
tested too, but most of their failures happen because they need the VS Code test runner.

fc_test.js picks one function from the file. It prefers functions with a string, number or boolean
parameter. Then it loads the file with common/ts_loader.js, which replaces vscode
and any missing packages with a fake object and stops the code from writing files or running commands.

fast-check makes 100 random inputs based on the parameter types. The test fails if the function:
- throws a TypeError, RangeError, ReferenceError or SyntaxError
- doesn't finish (async calls get 2 seconds, the whole file gets 60)

Errors the code throws on purpose are fine.
Files where nothing could be tested aren't in the CSV.

## Why vscode is faked

The vscode module only exists inside the VS Code app, so a file that imports it can't load with node.
Running the files inside a real VS Code (with @vscode/test-electron) was considered but not used:
- testing each file in its own VS Code, so a crash or hang only affects that file, would take about
  6,500 launches of 5 to 20 seconds each
- many extensions need other tools (like the Go, Python or Dart SDKs) or an open workspace to start
- only code reachable through commands and events could be called, not any function in a file
- the fake also stops the tested code from changing files or running commands

The task asks to test a function in each file, which is unit testing, and unit tests usually replace
outside dependencies like this. The downside is that the fake returns empty values, so code that needs
real VS Code data (settings, open documents) may not run, and some failures come from the fake (see Results).

## CSV columns

- FilePath: path of the file in the dataset
- TestCaseName: test_ plus the function name
- FunctionName: the function that was tested (Class.method for methods)
- Status: Passed or Failed
- ExpectedValue: what was checked
- ProvidedValue: what the function returned or threw
- ErrorMessage: first line of the error, only for failed tests
- FailureCategory: why it failed (null/undefined access, invalid input not handled, stack overflow, hang, ...)
- InputParamater: name and type of the parameter, plus the failing input for failed tests. One row per parameter.

## Results

Run on all 199 runnable repos: 6457 files had a function that could be tested (10704 rows in the CSV).
4433 passed and 2024 failed.

| Failure category | Files |
|---|---|
| Null/undefined access | 1275 |
| Hang | 263 |
| TypeError | 254 |
| ReferenceError | 150 |
| Invalid input not handled | 63 |
| RangeError | 14 |
| Stack overflow | 5 |

Hangs are 177 promises that didn't settle in 2 seconds and 86 files that hit the 60 second limit.
308 of the failures are in the repos' own test files. A lot of the null/undefined failures come from
the fake vscode object, for example reading `globalState` or a config value that isn't there.

Some failures caused by the generated input:
- almenon-arepl-vscode `ToAREPLLogic.scanForUnsafeKeywords`: text `"x#bD"` gives an invalid regular expression
- amir9480-vscode-laravel-extra-intellisense `EloquentProvider.getModelClass`: model name `"o~jG1ip?*"` gives an
  invalid regular expression because the name is put in a regex without escaping it
- atlassian-atlascode `formatDate`: date `"x$Z"` throws RangeError: Invalid time value
- dongli0x00-python-preview `SocketStream.writeInt32`: `-2` throws RangeError because the value is out of range
- almenon-arepl-vscode `wrapLineWithFunc`: a short string causes a stack overflow
