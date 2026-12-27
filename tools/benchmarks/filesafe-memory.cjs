/* Run with node --expose-gc; see filesafe-memory.md for baseline/fixed commands. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');

async function main () {
    if (!global.gc) throw new Error('Run with node --expose-gc');
    const args = process.argv.slice(2);
    const option = (name, fallback) => {
        const index = args.indexOf(`--${name}`);
        return index < 0 ? fallback : args[index + 1];
    };
    const files = Number(option('files', 1_000));
    const bytesPerFile = Number(option('bytes-per-file', 1_048_576));
    const cached = option('cached', 'false') === 'true';
    if (!Number.isSafeInteger(files) || files < 1 || !Number.isSafeInteger(bytesPerFile) || bytesPerFile < 128) {
        throw new Error('Expected positive integer --files and --bytes-per-file >= 128');
    }
    const modulePath = path.resolve(option('module', 'lib/umd/node/io.js'));
    const { FileSafe } = require(modulePath);
    const transportPath = path.join(path.dirname(modulePath), 'transport/filesystem/FsTransportSafe.js');
    const transport = fs.existsSync(transportPath) ? require(transportPath).FsTransportSafe : null;
    const registrySize = () => transport?.getActiveFileCount?.() ?? null;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atma-filesafe-memory-'));
    const collect = async () => {
        await new Promise(resolve => setImmediate(resolve));
        global.gc();
        await new Promise(resolve => setImmediate(resolve));
        global.gc();
        return process.memoryUsage();
    };
    const initial = await collect();
    let peak = { ...initial };
    const sample = () => {
        const memory = process.memoryUsage();
        for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], memory[key]);
    };
    // Keep payloads and FileSafe references inside one operation's scope.
    async function writeOne (index) {
        const prefix = `{"index":${index},"data":"`;
        const length = bytesPerFile - prefix.length - 2;
        const payload = prefix + randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length) + '"}';
        const file = new FileSafe(path.join(directory, `${index}.json`), {
            cached, processSafe: true, threadSafe: true
        });
        sample();
        await file.writeAsync(payload, { skipHooks: true });
        sample();
    }
    const timer = setInterval(sample, 10);
    const start = performance.now();
    try {
        const checkpoints = [];
        for (let i = 0; i < files; i++) {
            await writeOne(i);
            if ((i + 1) % Math.max(1, Math.floor(files / 4)) === 0) {
                checkpoints.push({ files: i + 1, memory: process.memoryUsage(), registrySize: registrySize() });
            }
        }
        const durationMs = performance.now() - start;
        clearInterval(timer);
        const retained = await collect();
        console.log(JSON.stringify({ modulePath, files, bytesPerFile, cached,
            totalBytes: files * bytesPerFile, durationMs, initial, peak, retained,
            retainedHeapDelta: retained.heapUsed - initial.heapUsed,
            registrySize: registrySize(), checkpoints }, null, 2));
    } finally {
        clearInterval(timer);
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
