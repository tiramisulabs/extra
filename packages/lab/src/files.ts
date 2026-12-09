import { randomBytes } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DiscordEpoch } from 'seyfert/lib/common';
import type { ModalAttachment } from './index';

/** Where a run's files are written, and the URL prefix its host serves them under. */
export interface RunFiles {
	dir: string;
	urlPrefix: string;
}

/**
 * Writes one run file, `<asset>.bin` beside its metadata, each created exclusively: the random asset in its URL is
 * the download capability. `check` runs before and after each write, and throws to stop a run that ended meanwhile.
 */
export async function saveRunFile(
	files: RunFiles,
	meta: { filename: string; content_type: string },
	bytes: Uint8Array,
	check: () => void = () => {},
): Promise<ModalAttachment> {
	const asset = randomBytes(32).toString('hex');
	await mkdir(files.dir, { recursive: true });
	check();
	const file: ModalAttachment = {
		id: String(((BigInt(Date.now()) - DiscordEpoch) << 22n) | BigInt(randomBytes(3).readUIntBE(0, 3) & 0x3fffff)),
		asset,
		filename: meta.filename,
		size: bytes.byteLength,
		content_type: meta.content_type,
		url: `${files.urlPrefix}${asset}/${encodeURIComponent(meta.filename)}`,
	};
	const bytesPath = resolve(files.dir, `${asset}.bin`),
		metadataPath = resolve(files.dir, `${asset}.json`);
	try {
		await writeFile(bytesPath, bytes, { flag: 'wx' });
		check();
		await writeFile(metadataPath, JSON.stringify(file), { flag: 'wx' });
		check();
		return file;
	} catch (error) {
		await Promise.all([unlink(bytesPath).catch(() => undefined), unlink(metadataPath).catch(() => undefined)]);
		throw error;
	}
}
