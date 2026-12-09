import { pathToFileURL } from 'node:url';
import { asJson, invokeSession } from '../bridge';
import { type RunFiles, saveRunFile } from '../files';
import type { JsonValue, Project, Session } from '../index';
import { describeProject } from '../project';
import {
	type BridgeEvent,
	type BridgeRequest,
	type BridgeResponse,
	isRecord,
	PROTOCOL_VERSION,
	validateBridgeRequest,
} from '../protocol';
import { createSession } from '../runtime';
import { errorText } from '../shared';

// argv: project module path and the in-process dispose timeout in ms, always; then the run's files dir and URL prefix.
const modulePath = process.argv[2];
const disposeTimeoutMs = Number(process.argv[3]);
const [filesDir, filesUrlPrefix] = process.argv.slice(4);
const files: RunFiles | undefined =
	filesDir && filesUrlPrefix ? { dir: filesDir, urlPrefix: filesUrlPrefix } : undefined;
let session: Session | undefined;
let queue = Promise.resolve();

const send = (message: BridgeResponse | BridgeEvent) => {
	if (process.connected) process.send?.(message);
};

type ProjectModule = Partial<Project> & { project?: Project; default?: Project };

/** Accepts a module exporting `project`, a default project, or the project itself, as CommonJS or ESM. */
async function loadProject(): Promise<Project> {
	let loaded: ProjectModule;
	try {
		loaded = require(modulePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ERR_REQUIRE_ESM') throw error;
		loaded = await import(pathToFileURL(modulePath).href);
	}
	const project =
		loaded.project ?? loaded.default ?? (loaded.setup || loaded.scenarios ? (loaded as Project) : undefined);
	if (!project) throw new Error('Project module has no project export');
	return project;
}

async function handle(request: BridgeRequest): Promise<JsonValue> {
	switch (request.type) {
		case 'project.describe':
			return asJson(describeProject(await loadProject()));
		case 'session.start': {
			if (session) throw new Error('Session already started');
			session = createSession(await loadProject(), request.payload, {
				disposeTimeoutMs,
				...(files && {
					storeUpload: async file =>
						(
							await saveRunFile(
								files,
								{ filename: file.filename, content_type: file.contentType ?? 'application/octet-stream' },
								file.data,
							)
						).url,
				}),
			});
			session.observe(event => send({ version: PROTOCOL_VERSION, type: 'event', event }));
			await session.start();
			return null;
		}
		case 'session.dispose':
			if (!session) throw new Error('Session is not started');
			await session.dispose();
			session = undefined;
			return null;
		default:
			if (!session) throw new Error('Session is not started');
			return invokeSession(session, request);
	}
}

/** The request ID to answer with, even when the request itself is invalid. */
function requestId(message: unknown): number {
	const id = isRecord(message) ? message.id : undefined;
	return typeof id === 'number' && Number.isSafeInteger(id) ? id : 0;
}

process.on('message', message => {
	queue = queue.then(async () => {
		try {
			validateBridgeRequest(message);
			send({ version: PROTOCOL_VERSION, type: 'result', id: message.id, ok: true, value: await handle(message) });
			// Both requests end the worker's job; disconnecting lets the process exit on its own.
			if (message.type === 'session.dispose' || message.type === 'project.describe') process.disconnect?.();
		} catch (error) {
			send({ version: PROTOCOL_VERSION, type: 'result', id: requestId(message), ok: false, error: errorText(error) });
		}
	});
});
