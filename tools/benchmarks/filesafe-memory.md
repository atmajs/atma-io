# FileSafe memory benchmark

The TypeScript implementation at baseline commit `228b645dd7b52158056728e11cd088d2e0aff952` retains every `SafeFile` in `FsTransportSafe.SAFE_FILES`, including its last serialized `content`. Disabling the public `File` cache does not affect that registry.

The fix counts outstanding transport operations and evicts an entry when its final operation completes. Both reads and writes pin the entry. Write promises settle after cross-process lock release, and idle writers clear `content` and `pending`. Disk reads and backup recovery serialize with subsequent writes. Public asynchronous reads now forward safety settings to the safe transport, including when a fresh instance is created after eviction.

## Run

Run from the repository root with dependencies installed. Compile the **unchanged source before applying the fix** to preserve the baseline (already done for the measurements below):

```sh
node node_modules/typescript/bin/tsc -p tsconfig-build.json --emitDeclarationOnly false --declaration false --outDir test/tmp/filesafe-baseline
```

After applying the fix, compile its source separately:

```sh
node node_modules/typescript/bin/tsc -p tsconfig-build.json --emitDeclarationOnly false --declaration false --outDir test/tmp/filesafe-fixed
```

Run each command separately so the processes do not compete for memory or disk:

```sh
node --expose-gc --max-old-space-size=4096 tools/benchmarks/filesafe-memory.cjs --module test/tmp/filesafe-baseline/export.js
node --expose-gc --max-old-space-size=4096 tools/benchmarks/filesafe-memory.cjs --module test/tmp/filesafe-fixed/export.js
node --expose-gc --max-old-space-size=4096 tools/benchmarks/filesafe-memory.cjs --module test/tmp/filesafe-fixed/export.js --files 2000
node --expose-gc --max-old-space-size=4096 tools/benchmarks/filesafe-memory.cjs --module test/tmp/filesafe-fixed/export.js --cached true
```

All commands work as single lines in PowerShell and Bash. `--bytes-per-file` defaults to `1048576`; `--files` defaults to `1000`. Without `--module`, the script loads the existing UMD bundle, which must be rebuilt separately to measure source changes.

Each operation constructs a unique, exactly sized JSON string using random hex data, creates a `FileSafe`, and awaits its write with `skipHooks: true`, `processSafe: true`, and `threadSafe: true`. Payloads and consumer references leave scope after each write. No cache-clearing or disposal methods are called. Files remain on disk through the measurement, then the benchmark removes its own temporary directory.

Memory is sampled around each write and every 10 ms; reported peaks are sampled maxima, not allocator-level maxima. Forced GC runs only before and after the workload, twice across event-loop turns. Duration includes payload generation, sampling and writes, but excludes final GC and temporary-file cleanup. Output includes raw byte counts for heap, RSS, external memory and array buffers, plus quarter-workload checkpoints. Registry size is available for the fixed source compilation; the baseline and bundled builds do not expose that diagnostic and report `null`.

## Recorded results

Windows, Node.js v26.13.1, 2026-12-27. Each file is 1 MiB; 1,000 files total 0.977 GiB. Raw measurements are in [filesafe-memory.results.json](./filesafe-memory.results.json).

| Metric | Baseline, 1,000 files | Fixed, 1,000 files | Fixed, 2,000 files | Fixed, 1,000 files, cached |
|---|---:|---:|---:|---:|
| Initial heap, MiB | 5.38 | 5.39 | 5.39 | 5.39 |
| Peak heap, MiB | 1,006.24 | 34.06 | 34.09 | 33.81 |
| Heap after GC, MiB | 1,006.05 | 4.90 | 4.92 | 5.53 |
| Retained heap increase, MiB | 1,000.66 | -0.49 | -0.46 | 0.14 |
| Peak RSS, MiB | 1,121.32 | 149.43 | 149.91 | 147.76 |
| RSS after GC, MiB | 1,054.80 | 76.84 | 77.48 | 77.29 |
| Peak external memory, MiB | 73.15 | 71.65 | 72.15 | 70.65 |
| External memory after GC, MiB | 2.15 | 2.15 | 2.15 | 2.15 |
| Write duration, seconds | 2.692 | 3.737 | 7.580 | 3.714 |
| Registry entries after completion | unavailable | 0 | 0 | 0 |

The baseline retains approximately the entire payload volume. Doubling the fixed workload leaves peak and retained heap approximately unchanged. Small negative deltas reflect collection of startup allocations. With caching enabled, the public `File` cache still intentionally retains instances and metadata; serialized write payloads are released. These are individual local runs, not a throughput study; the fixed write completion also waits for lock close/unlink, which the baseline did not. The dequanto WETH workload has not been rerun here.

## Regression checks

```sh
node node_modules/atma/index.js test test/node/safe-lifecycle.spec.ts
node node_modules/atma/index.js test node
```

The new tests cover sequential/repeated writes, both cache settings, coalescing, pending reads, synchronous completion callbacks, save/rename/acquisition failures, recovery, payload release, registry eviction, delayed lock release, read-before-write recovery, and a real second process paused while holding its lock and backup. The complete Node suite passes with 155 reported assertions; TypeScript compilation passes. Browser tests were not run.
