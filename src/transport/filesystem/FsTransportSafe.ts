import * as __fs from 'fs';
import { TCallback } from '../../util/types';
import { IFileTransport } from '../custom';
import { FsTransport } from './FsTransport'
import { SafeFile } from './safe/SafeFile';
import { IFileSettings } from '@src/interfaces/IFile';

export namespace FsTransportSafe {

    const SAFE_FILES = Object.create(null) as {
        [path: string]: { file: SafeFile, users: number };
    }

    /** Internal diagnostic: entries represent outstanding operations, not a cache. */
    export function getActiveFileCount () {
        return Object.keys(SAFE_FILES).length;
    }

    async function useFile<T> (path: string, options: IFileSettings, action: (file: SafeFile) => PromiseLike<T>): Promise<T> {
        let entry = SAFE_FILES[path] ?? (SAFE_FILES[path] = {
            file: new SafeFile(path, options),
            users: 0
        });
        entry.users++;
        try {
            return await action(entry.file);
        } finally {
            // Reads also pin the entry: backup recovery may still be touching disk.
            if (--entry.users === 0 && SAFE_FILES[path] === entry) {
                delete SAFE_FILES[path];
            }
        }
    }

    export const File = <IFileTransport>{
        ...FsTransport.File,

        save(path: string, content: string | Buffer, options: __fs.WriteFileOptions) {
            throw new Error('Sync methods are not supported in FsTransportSafe')
        },
        saveAsync(path: string, content: string | Buffer, options: __fs.WriteFileOptions & IFileSettings, cb: TCallback) {
            useFile(path, options, file => file.writeAsync(content, options))
                .then(result => cb(null, result), err => cb(err));
        },

        read(path, encoding) {
            throw new Error('Sync methods are not supported in FsTransportSafe')
        },
        readAsync(path: string, encoding, cb: TCallback, options?: IFileSettings) {
            useFile(path, options, file => file.readAsync(encoding, options))
                .then(result => cb(null, result), err => cb(err));
        },
    };

    export const Directory = FsTransport.Directory;

}

