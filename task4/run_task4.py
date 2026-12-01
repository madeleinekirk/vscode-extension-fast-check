"""Runs race_test.js on every TypeScript file in the runnable repos and writes the task 4 CSV."""

import argparse
import csv
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "task3"))
from run_task3 import WORK_DIR, ts_files  # same files and built repos as task 3

RACE_TEST = os.path.join(ROOT, "task4", "race_test.js")
TIMEOUT = 300


def run_file(path, repo_dir, num_runs):
    try:
        p = subprocess.run(["node", RACE_TEST, path, str(num_runs)], cwd=repo_dir,
                           capture_output=True, text=True, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return {"candidates": [], "found": [], "timeout": True}
    for line in reversed(p.stdout.splitlines()):
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and "candidates" in obj:
            return obj
    return {"candidates": [], "found": []}  # file could not be loaded or node crashed


def test_repo(repo, args):
    built = os.path.join(WORK_DIR, repo)
    repo_dir = built if os.path.isdir(built) else os.path.join(os.path.abspath(args.dataset), repo)
    rows, stats = [], {"candidates": 0, "found": 0, "timeouts": 0}
    for path in ts_files(repo_dir):
        rel = os.path.relpath(path, repo_dir)
        file_path = os.path.join(os.path.basename(os.path.normpath(args.dataset)), repo, rel)
        r = run_file(path, repo_dir, args.num_runs)
        stats["candidates"] += len(r["candidates"])
        stats["found"] += len(r["found"])
        stats["timeouts"] += r.get("timeout", 0)
        if r["found"]:
            location = ";".join(str(x["line"]) for x in r["found"])
            consequence = "; ".join(f"{x['function']}: {x['consequence']}" for x in r["found"])
            rows.append([file_path, "Y", location, consequence])
        else:
            rows.append([file_path, "N", "NA", "NA"])
    print(repo, len(rows), "files,", stats["found"], "found", flush=True)
    return rows, stats


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--num-runs", type=int, default=100)
    parser.add_argument("--only", nargs="*")
    args = parser.parse_args()

    with open(os.path.join(ROOT, "results", "task2_runnable_repos.txt")) as f:
        repos = [line.strip() for line in f if line.strip()]
    if args.only:
        repos = [r for r in repos if r in args.only]

    with ThreadPoolExecutor(args.jobs) as pool:
        results = list(pool.map(lambda r: test_repo(r, args), repos))

    out = os.path.join(ROOT, "results", "task4_results.csv")
    with open(out, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["FilePath", "Found", "Location", "ObservedConsequence"])
        for rows, _ in results:
            w.writerows(rows)
    files = sum(len(rows) for rows, _ in results)
    total = {k: sum(s[k] for _, s in results) for k in ["candidates", "found", "timeouts"]}
    with_race = sum(1 for rows, _ in results for row in rows if row[1] == "Y")
    print(f"wrote {files} files to {out}")
    print(f"{total['candidates']} candidate functions, {total['found']} races confirmed in {with_race} files,"
          f" {total['timeouts']} files timed out")


if __name__ == "__main__":
    main()
