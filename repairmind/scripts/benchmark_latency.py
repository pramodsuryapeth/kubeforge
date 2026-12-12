"""Diagnosis latency benchmark over the golden set.

Measures the deterministic retrieval/diagnosis path with the same isolation as
the golden-set evaluator: no live outcomes, no verified cases and no local
model. Reports per-case and aggregate p50/p95/p99 latency plus throughput.

This is an informational benchmark, not a CI threshold: wall-clock bounds are
noisy on shared runners. Use --json for machine-readable output.

Run: python scripts/benchmark_latency.py --iterations 50
"""
import argparse
import json
import os
import statistics
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Must be set before importing app modules, exactly like the golden evaluator.
_EVAL_TMP = tempfile.mkdtemp(prefix="kubeforge-ai-bench-")
os.environ["OUTCOMES_PATH"] = os.path.join(_EVAL_TMP, "outcomes.json")
os.environ["CASES_ENABLED"] = "false"
os.environ["LOCAL_MODEL_ENABLED"] = "false"

if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from repairmind.diagnose import diagnose  # noqa: E402
from eval.evaluate_golden_set import load_golden_set  # noqa: E402

_PASSTHROUGH = (
    "os", "issue_key", "issue_label", "signatures", "suggested_issue_key",
    "current_state", "requirements", "context", "top_k",
)


def run_case(case):
    kwargs = {key: case[key] for key in _PASSTHROUGH if key in case}
    diagnose(case.get("failure", ""), case.get("evidence") or [], **kwargs)


def percentile(sorted_values, fraction):
    if not sorted_values:
        return 0.0
    index = min(len(sorted_values) - 1, max(0, int(round(fraction * (len(sorted_values) - 1)))))
    return sorted_values[index]


def summarize(samples_ms):
    ordered = sorted(samples_ms)
    return {
        "runs": len(ordered),
        "mean_ms": round(statistics.fmean(ordered), 2) if ordered else 0.0,
        "p50_ms": round(percentile(ordered, 0.50), 2),
        "p95_ms": round(percentile(ordered, 0.95), 2),
        "p99_ms": round(percentile(ordered, 0.99), 2),
        "max_ms": round(ordered[-1], 2) if ordered else 0.0,
    }


def benchmark(iterations=50, warmup=3):
    cases = load_golden_set()

    for _ in range(max(0, warmup)):
        for case in cases:
            run_case(case)

    per_case = {}
    samples = []
    started = time.perf_counter()
    for _ in range(max(1, iterations)):
        for case in cases:
            begin = time.perf_counter()
            run_case(case)
            elapsed = (time.perf_counter() - begin) * 1000.0
            per_case.setdefault(case.get("id"), []).append(elapsed)
            samples.append(elapsed)
    wall = time.perf_counter() - started

    return {
        "cases": len(cases),
        "iterations": max(1, iterations),
        "aggregate": {
            **summarize(samples),
            "wall_seconds": round(wall, 3),
            "cases_per_second": round(len(samples) / wall, 1) if wall > 0 else 0.0,
        },
        "per_case": {
            case_id: summarize(values) for case_id, values in sorted(per_case.items())
        },
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--iterations", type=int, default=50, help="passes over the golden set")
    parser.add_argument("--warmup", type=int, default=3, help="untimed passes before measuring")
    parser.add_argument("--json", action="store_true", help="print JSON instead of a table")
    args = parser.parse_args(argv)

    result = benchmark(args.iterations, args.warmup)
    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0

    agg = result["aggregate"]
    print(f"golden cases: {result['cases']}  iterations: {result['iterations']}  runs: {agg['runs']}")
    print(f"p50 {agg['p50_ms']} ms | p95 {agg['p95_ms']} ms | p99 {agg['p99_ms']} ms | "
          f"max {agg['max_ms']} ms | {agg['cases_per_second']} cases/s")
    print("\nslowest cases (p95):")
    slowest = sorted(result["per_case"].items(), key=lambda item: item[1]["p95_ms"], reverse=True)[:10]
    for case_id, stats in slowest:
        print(f"  {case_id:<42} p50 {stats['p50_ms']:>7} ms  p95 {stats['p95_ms']:>7} ms")
    return 0


if __name__ == "__main__":
    sys.exit(main())
