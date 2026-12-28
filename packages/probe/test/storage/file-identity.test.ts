import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { exactFileNumber, fileNumberSchema, lookAt, lookAtOpen, lookAtSync, sameFile, syncDirectory } from '../../src/storage/file-identity.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('file identity', () => {
  it('names one file by its path and by its open handle', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-identity-')); roots.push(root);
    const filename = path.join(root, 'one'), other = path.join(root, 'two');
    await writeFile(filename, 'one'); await writeFile(other, 'two');
    const handle = await open(filename, 'r');
    try {
      expect(sameFile(await lookAt(filename), await lookAtOpen(handle))).toBe(true);
      expect(sameFile(lookAtSync(filename), await lookAtOpen(handle))).toBe(true);
      expect(sameFile(await lstat(filename, { bigint: true }), await handle.stat({ bigint: true }))).toBe(true);
      expect(sameFile(await lookAt(other), await lookAtOpen(handle))).toBe(false);
    } finally { await handle.close(); }
    await syncDirectory(root);
  });

  it('keeps a number exact, also one past what a JavaScript number holds', () => {
    const last = BigInt(Number.MAX_SAFE_INTEGER);
    expect(exactFileNumber(last)).toBe(Number.MAX_SAFE_INTEGER);
    expect(exactFileNumber(last + 1n)).toBe('0x20000000000000');
    expect(exactFileNumber(last + 1n)).not.toBe(exactFileNumber(last + 2n));
    for (const value of [0n, last, last + 1n, 0xffff_ffff_ffff_ffffn]) expect(fileNumberSchema.safeParse(exactFileNumber(value)).success).toBe(true);
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '7', '0x7']) expect(fileNumberSchema.safeParse(value).success).toBe(false);
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('CREATE TABLE slots (ino INTEGER NOT NULL)');
      database.prepare('INSERT INTO slots VALUES (?)').run(exactFileNumber(last + 1n));
      expect(database.prepare('SELECT ino FROM slots').get()!.ino).toBe('0x20000000000000');
    } finally { database.close(); }
  });

  it('reads device 0 as unknown on Windows only', () => {
    expect(sameFile({ dev: 0, ino: 7 }, { dev: 9, ino: 7 }, 'win32')).toBe(true);
    expect(sameFile({ dev: 9n, ino: 7n }, { dev: 0n, ino: 7n }, 'win32')).toBe(true);
    expect(sameFile({ dev: 0, ino: 7 }, { dev: 9, ino: 8 }, 'win32')).toBe(false);
    expect(sameFile({ dev: 3, ino: 7 }, { dev: 9, ino: 7 }, 'win32')).toBe(false);
    expect(sameFile({ dev: 0, ino: 7 }, { dev: 9, ino: 7 }, 'linux')).toBe(false);
  });

  it.each(['win32', 'linux'] as const)('never matches an identity that was not recorded on %s', platform => {
    expect(sameFile({ dev: null, ino: null }, { dev: null, ino: null }, platform)).toBe(false);
    expect(sameFile({ dev: null, ino: 7 }, { dev: 0, ino: 7 }, platform)).toBe(false);
    expect(sameFile({ dev: 0, ino: 7 }, { dev: null, ino: 7 }, platform)).toBe(false);
    expect(sameFile({ dev: 0, ino: 7 }, { dev: 0, ino: null }, platform)).toBe(false);
  });
});
