import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { fork } from 'child_process';
import { File } from '../../src/File';
import { FileSafe } from '../../src/FileSafe';
import { FsTransportSafe } from '../../src/transport/filesystem/FsTransportSafe';
import { FileFsTransport } from '../../src/transport/filesystem/fs_file';
import { SafeFile } from '../../src/transport/filesystem/safe/SafeFile';
import { LockFile } from '../../src/transport/filesystem/safe/LockFile';

const root = path.resolve('test/tmp/safe-lifecycle').replace(/\\/g, '/');
const filename = (name: string) => `${root}/${name}.json`;
const save = (name: string, value: string, threadSafe = true) => new Promise<void>((resolve, reject) => {
    FsTransportSafe.File.saveAsync(filename(name), value, { threadSafe }, err => err ? reject(err) : resolve());
});
const read = (name: string) => new Promise<string>((resolve, reject) => {
    FsTransportSafe.File.readAsync(filename(name), 'utf8', (err, value) => err ? reject(err) : resolve(value));
});
const idle = () => assert.strictEqual(FsTransportSafe.getActiveFileCount(), 0);
const released = (file: SafeFile) => {
    assert.strictEqual((file as any).content, null);
    assert.strictEqual((file as any).pending, null);
    assert.strictEqual((file as any).busy, false);
    assert.strictEqual((file as any).listeners.length, 0);
};

// Pause actual disk writes at a deterministic boundary, without sleeps or GC.
async function gateWrites (test: (next: () => Promise<{ data: string | Buffer, finish: (error?: Error) => void }>) => Promise<void>) {
    const original = FileFsTransport.saveAsync;
    let queued = [];
    let waiting;
    FileFsTransport.saveAsync = (file, data, options, cb) => {
        const write = {
            data,
            finish: (error?: Error) => error ? cb(error) : original(file, data, options, cb)
        };
        if (waiting) {
            const resolve = waiting;
            waiting = null;
            resolve(write);
        } else {
            queued.push(write);
        }
    };
    try {
        await test(() => queued.length ? Promise.resolve(queued.shift()) : new Promise(resolve => { waiting = resolve; }));
    } finally {
        FileFsTransport.saveAsync = original;
    }
}

UTest({
    $config: { timeout: 15_000 },
    $before () {
        fs.mkdirSync(root, { recursive: true });
    },
    $after () {
        File.clearCache();
        fs.rmSync(root, { recursive: true, force: true });
    },
    async 'distinct and repeated writes evict with either cache setting' () {
        for (const cached of [false, true]) {
            for (let i = 0; i < 32; i++) {
                const file = new FileSafe(filename(`many-${cached}-${i}`), { cached, threadSafe: true });
                await file.writeAsync(`value-${i}`, { skipHooks: true });
                assert.strictEqual(file.content, null);
                idle();
            }
            const target = filename(`repeat-${cached}`);
            const first = new FileSafe(target, { cached, threadSafe: true });
            for (let i = 0; i < 8; i++) {
                const file = new FileSafe(target, { cached, threadSafe: true });
                assert.strictEqual(file === first, cached);
                await file.writeAsync(`value-${i}`, { skipHooks: true });
                assert.strictEqual(fs.readFileSync(target, 'utf8'), `value-${i}`);
                idle();
            }
        }
    },
    async 'idle SafeFile releases strings and buffers' () {
        const file = new SafeFile(filename('contents'), { threadSafe: true });
        for (const data of ['first', Buffer.from('second'), '']) {
            await file.writeAsync(data);
            released(file);
            assert.strictEqual(fs.existsSync(filename('contents') + '.lock'), false);
        }
    },
    async 'pending writes coalesce and active reads return the latest value' () {
        await gateWrites(async next => {
            const first = save('concurrent', 'first');
            const active = await next();
            const second = save('concurrent', 'second');
            const third = save('concurrent', 'third');
            assert.strictEqual(await read('concurrent'), 'third');
            assert.strictEqual(FsTransportSafe.getActiveFileCount(), 1);
            active.finish();
            const pending = await next();
            await first;
            assert.strictEqual(pending.data, 'third');
            assert.strictEqual(FsTransportSafe.getActiveFileCount(), 1);
            const fourth = save('concurrent', 'fourth');
            assert.strictEqual(await read('concurrent'), 'fourth');
            pending.finish();
            const last = await next();
            assert.strictEqual(last.data, 'fourth');
            last.finish();
            await Promise.all([second, third, fourth]);
            idle();
            assert.strictEqual(await read('concurrent'), 'fourth');
            idle();
        });
    },
    async 'public FileSafe reads use the active writer and recover backups after eviction' () {
        await gateWrites(async next => {
            const target = filename('public-read');
            const options = { cached: false, threadSafe: true };
            const first = new FileSafe(target, options).writeAsync('first', { skipHooks: true });
            const active = await next();
            const second = new FileSafe(target, options).writeAsync('latest', { skipHooks: true });
            // File.writeAsync awaits hooks before entering the transport.
            await Promise.resolve();
            assert.strictEqual(await new FileSafe(target, options).readAsync({ skipHooks: true }), 'latest');
            active.finish();
            (await next()).finish();
            await Promise.all([first, second]);
            idle();
            fs.writeFileSync(target + '.bak', 'recovered');
            assert.strictEqual(await new FileSafe(target, options).readAsync({ skipHooks: true }), 'recovered');
            assert.strictEqual(fs.existsSync(target + '.lock'), false);
            assert.strictEqual(fs.existsSync(target + '.bak'), false);
            idle();
        });
    },
    async 'failure rejects its callers and pending writes recover' () {
        await gateWrites(async next => {
            const error = new Error('injected save failure');
            const file = new SafeFile(filename('failure'), { threadSafe: true });
            const failed = Promise.resolve(file.writeAsync('failed')).then(() => assert.fail('must reject'), err => assert.strictEqual(err, error));
            const active = await next();
            const pending = Promise.resolve(file.writeAsync('recovered'));
            active.finish(error);
            const recovery = await next();
            await failed;
            recovery.finish();
            await pending;
            released(file);
            assert.strictEqual(file.errored, null);
            assert.strictEqual(fs.readFileSync(filename('failure'), 'utf8'), 'recovered');

            const failedAgain = save('registry-failure', 'failed').then(() => assert.fail('must reject'), err => assert.strictEqual(err, error));
            (await next()).finish(error);
            await failedAgain;
            idle();
            const recovered = save('registry-failure', 'recovered');
            (await next()).finish();
            await recovered;
            idle();
        });
    },
    async 'failed idle writes release buffers and lock acquisition failures recover' () {
        const file = new SafeFile(filename('failed-idle'), { threadSafe: true });
        const error = new Error('injected lock failure');
        const acquire = file.lockOutProc.acquire;
        let releases = 0;
        const release = file.lockOutProc.release;
        file.lockOutProc.acquire = () => Promise.reject(error);
        file.lockOutProc.release = function () { releases++; return release.call(this); };
        await Promise.resolve(file.writeAsync(Buffer.alloc(1_024))).then(
            () => assert.fail('must reject'), err => assert.strictEqual(err, error)
        );
        released(file);
        assert.strictEqual(releases, 0, 'must not release a lock that was not acquired');
        file.lockOutProc.acquire = acquire;
        await file.writeAsync('recovered');
        released(file);
        assert.strictEqual(releases, 1);
        assert.strictEqual(file.errored, null);
    },
    async 'rename failure preserves backup recovery and clears payloads' () {
        const file = new SafeFile(filename('rename-error'), { threadSafe: true });
        const original = FileFsTransport.renameAsync;
        const error = Object.assign(new Error('injected rename failure'), { code: 'EIO' });
        FileFsTransport.renameAsync = (from, to, cb) => cb(error);
        try {
            await Promise.resolve(file.writeAsync('backup')).then(
                () => assert.fail('must reject'), err => assert.strictEqual(err, error)
            );
            released(file);
            assert.strictEqual(fs.existsSync(filename('rename-error') + '.lock'), false);
        } finally {
            FileFsTransport.renameAsync = original;
        }
        assert.strictEqual(await file.readAsync(), 'backup');
        await file.writeAsync('recovered');
        released(file);
    },
    async 'in-process coalescing accepts writes from completion callbacks' () {
        await gateWrites(async next => {
            const file = new SafeFile(filename('reentrant'));
            let pending: Promise<void>;
            const first = file.writeAsync('first');
            first.done(() => { pending = Promise.resolve(file.writeAsync('second')); });
            (await next()).finish();
            const second = await next();
            assert.strictEqual(second.data, 'second');
            assert.strictEqual(await file.readAsync(), 'second');
            second.finish();
            await pending;
            released(file);
        });
    },
    async 'registry remains pinned until asynchronous lock release completes' () {
        const original = SafeFile.prototype.writeAsync;
        let instance: SafeFile;
        let unblock: () => void;
        let entered: () => void;
        const releasing = new Promise<void>(resolve => { entered = resolve; });
        SafeFile.prototype.writeAsync = function (data, options) {
            instance = this;
            const release = this.lockOutProc.release.bind(this.lockOutProc);
            this.lockOutProc.release = async () => {
                await new Promise<void>(resolve => { unblock = resolve; entered(); });
                await release();
            };
            SafeFile.prototype.writeAsync = original;
            return original.call(this, data, options);
        };
        try {
            let completed = false;
            const first = save('releasing', 'first').then(() => { completed = true; });
            await releasing;
            assert.strictEqual(completed, false);
            assert.strictEqual(FsTransportSafe.getActiveFileCount(), 1);
            const second = save('releasing', 'second');
            assert.strictEqual(await read('releasing'), 'second');
            // Only gate the first release.
            const held = unblock;
            instance.lockOutProc.release = Object.getPrototypeOf(instance.lockOutProc).release;
            held();
            await Promise.all([first, second]);
            released(instance);
            idle();
            assert.strictEqual(fs.readFileSync(filename('releasing'), 'utf8'), 'second');
        } finally {
            SafeFile.prototype.writeAsync = original;
        }
    },
    async 'read recovery pins the entry and precedes a new writer' () {
        fs.writeFileSync(filename('read-first') + '.bak', 'backup');
        const original = FileFsTransport.existsAsync;
        let resume: () => void;
        let entered: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        FileFsTransport.existsAsync = (file, cb) => {
            resume = () => original(file, cb);
            entered();
        };
        try {
            const reading = read('read-first');
            await started;
            const writing = save('read-first', 'latest');
            assert.strictEqual(FsTransportSafe.getActiveFileCount(), 1);
            assert.strictEqual(await read('read-first'), 'latest');
            FileFsTransport.existsAsync = original;
            resume();
            assert.strictEqual(await reading, 'backup');
            await writing;
            idle();
            assert.strictEqual(fs.readFileSync(filename('read-first'), 'utf8'), 'latest');
            assert.strictEqual(fs.existsSync(filename('read-first') + '.bak'), false);
        } finally {
            FileFsTransport.existsAsync = original;
        }
    },
    async 'read errors evict and permit subsequent recovery' () {
        const original = FileFsTransport.existsAsync;
        const error = new Error('injected read failure');
        FileFsTransport.existsAsync = (file, cb) => cb(error);
        try {
            await read('read-error').then(() => assert.fail('must reject'), err => assert.strictEqual(err, error));
            idle();
        } finally {
            FileFsTransport.existsAsync = original;
        }
        await save('read-error', 'recovered', false);
        assert.strictEqual(await read('read-error'), 'recovered');
        idle();
    },
    async 'fresh reads and writes coordinate with a writer in another process' () {
        const target = filename('cross-process');
        const child = fork(path.resolve('node_modules/atma/index.js'), [
            'run', '--TEST', 'TEST', 'test/fixtures/safe-writer.ts', target
        ], { silent: true });
        let stderr = '';
        child.stderr.on('data', data => { stderr += data; });
        const exited = new Promise<number>(resolve => child.once('exit', resolve));
        const original = LockFile.prototype.acquire;
        try {
            await new Promise<void>((resolve, reject) => {
                child.once('error', reject);
                child.once('exit', code => reject(new Error(`Worker exited early: ${code}: ${stderr}`)));
                child.once('message', message => {
                    assert.strictEqual(message, 'backup-written');
                    resolve();
                });
            });
            let attempted: () => void;
            const acquiring = new Promise<void>(resolve => { attempted = resolve; });
            LockFile.prototype.acquire = function () {
                attempted();
                return original.call(this);
            };
            const options = { cached: false, threadSafe: true };
            const reading = new FileSafe(target, options).readAsync({ skipHooks: true });
            // Proves a fresh read requests the cross-process lock before recovery.
            await acquiring;
            const writing = new FileSafe(target, options).writeAsync('parent', { skipHooks: true });
            assert.strictEqual(FsTransportSafe.getActiveFileCount(), 1);
            child.send('release');
            assert.strictEqual(await reading, 'child');
            await writing;
            assert.strictEqual(await exited, 0, stderr);
            assert.strictEqual(fs.readFileSync(target, 'utf8'), 'parent');
            assert.strictEqual(fs.existsSync(target + '.bak'), false);
            assert.strictEqual(fs.existsSync(target + '.lock'), false);
            idle();
        } finally {
            LockFile.prototype.acquire = original;
            if (child.exitCode == null) child.kill();
        }
    }
});
