import { FileSafe } from '../../src/FileSafe';
import { FileFsTransport } from '../../src/transport/filesystem/fs_file';

// Hold a real cross-process lock with a fully written backup, before rename.
const target = process.argv[process.argv.length - 1];
const original = FileFsTransport.saveAsync;
FileFsTransport.saveAsync = (file, data, options, cb) => {
    original(file, data, options, error => {
        if (error) return cb(error);
        process.once('message', () => cb(null));
        process.send('backup-written');
    });
};
new FileSafe(target, { cached: false, threadSafe: true })
    .writeAsync('child', { skipHooks: true })
    .then(() => process.disconnect(), error => {
        console.error(error);
        process.exit(1);
    });
