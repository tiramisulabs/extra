import type { UploadedFile } from './contracts';
import { arrayValue, asRecord, normalizeFile, stringValue } from './state-normalization';

const IMAGE_TYPES: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
};

/** Discord sniffs an upload's type when the request names none; the extension is enough to tell images apart. */
const contentTypeOf = (filename: string) => IMAGE_TYPES[filename.split('.').pop()?.toLowerCase() ?? ''];

/**
 * The message body as Discord applies it: every file uploaded with the request becomes an attachment, whether or not
 * `attachments` describes it. `attachments` lists what stays (an edit that omits it keeps `current`); a listed entry
 * whose filename matches an upload only describes that file. With `store`, an upload's bytes are kept there and its
 * attachment links to them.
 */
export async function withUploads(
	body: Record<string, unknown>,
	files: unknown,
	current: readonly unknown[] = [],
	store?: (file: UploadedFile) => string | Promise<string>,
): Promise<Record<string, unknown>> {
	const uploads = arrayValue(files).map(normalizeFile);
	if (uploads.length === 0) return body;
	const listed = body.attachments === undefined ? [...current] : arrayValue(body.attachments);
	const described = new Map(listed.map(entry => [stringValue(asRecord(entry).filename), asRecord(entry)]));
	const uploaded = [];
	for (const upload of uploads) {
		const { id: _index, ...description } = described.get(upload.filename) ?? {};
		const contentType = upload.contentType ?? contentTypeOf(upload.filename) ?? 'application/octet-stream';
		const bytes = upload.data instanceof Uint8Array ? upload.data : undefined;
		const url = bytes && store ? await store({ filename: upload.filename, contentType, data: bytes }) : undefined;
		uploaded.push({
			...description,
			filename: upload.filename,
			...(upload.size === undefined ? {} : { size: upload.size }),
			content_type: contentType,
			...(url === undefined ? {} : { url }),
		});
	}
	const names = new Set(uploads.map(upload => upload.filename));
	const kept = listed.filter(entry => !names.has(stringValue(asRecord(entry).filename) ?? ''));
	return { ...body, attachments: [...kept, ...uploaded] };
}
