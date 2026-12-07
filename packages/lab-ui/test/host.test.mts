import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { type HostedOptions, type LabHost, startHost } from '@slipher/lab/host';
import type { LabSnapshot } from '../src/bridge';
import { shortRevision } from '../src/format';
import { HostClient } from '../src/HostClient';

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<string> {
	const decoder = new TextDecoder();
	const deadline = Date.now() + 5000;
	let text = '';
	while (!text.includes(needle)) {
		if (Date.now() > deadline) throw new Error(`SSE did not emit ${needle}`);
		const chunk = await reader.read();
		if (chunk.done) throw new Error(`SSE closed before ${needle}`);
		text += decoder.decode(chunk.value, { stream: true });
	}
	return text;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
	const { port } = server.address() as AddressInfo;
	await new Promise(done => server.close(done));
	return port;
}

function browser(origin: string): typeof fetch {
	let cookie = '';
	return async (input, init = {}) => {
		const headers = new Headers(init.headers);
		headers.set('origin', origin);
		if (cookie) headers.set('cookie', cookie);
		const response = await fetch(input, { ...init, headers });
		for (const value of response.headers.getSetCookie()) {
			const pair = value.split(';')[0];
			cookie = /max-age=0/i.test(value) ? '' : pair;
		}
		return response;
	};
}

const dataDirs: string[] = [];
after(async () => {
	await Promise.all(dataDirs.map(dir => rm(dir, { recursive: true, force: true })));
});
async function tempDataDir(prefix = 'lab-ui-hosted-'): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dataDirs.push(dir);
	return dir;
}

async function hostedHost(
	port: number,
	revision: string,
	hosted: Partial<HostedOptions> = {},
	fixture = 'project.cjs',
) {
	const origin = `http://127.0.0.1:${port}`;
	const host = await startHost({
		projectModule: resolve(process.cwd(), '../lab/test/fixtures', fixture),
		port,
		dataDir: await tempDataDir(),
		hosted: { publicOrigin: origin, access: { mode: 'trusted-proxy' }, ...hosted },
		build: { revision, ref: 'pr-1' },
	});
	return { host, origin };
}

/** freePort() releases the port before the host listens, so retry when another test grabs it in between. */
async function hostedHostOnFreePort(revision: string, hosted: Partial<HostedOptions> = {}) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await hostedHost(await freePort(), revision, hosted);
		} catch (error) {
			if (attempt >= 5 || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
		}
	}
}

function waitFor(
	client: HostClient,
	check: (snapshot: LabSnapshot) => boolean,
	timeoutMs = 5000,
): Promise<LabSnapshot> {
	return new Promise((done, reject) => {
		const timeout = setTimeout(() => reject(new Error('snapshot condition not reached')), timeoutMs);
		const stop = client.subscribe(snapshot => {
			if (!check(snapshot)) return;
			clearTimeout(timeout);
			stop();
			done(snapshot);
		});
		void client.connect().then(snapshot => {
			if (!check(snapshot)) return;
			clearTimeout(timeout);
			stop();
			done(snapshot);
		});
	});
}

const panelIn = (snapshot: LabSnapshot) =>
	snapshot.conversations[`alice:${snapshot.session?.refs.channel}`]?.messages.some(
		item => item.payload.content === 'Panel',
	);

const PROJECT_FIXTURE = resolve(process.cwd(), '../lab/test/fixtures/project.cjs');

describe('HostClient HTTP flows', { concurrency: true }, () => {
	test('drives a session over HTTP, survives tab reload, uploads files, and surfaces failures', async () => {
		const dir = await tempDataDir('lab-files-client-');
		const host = await startHost({ projectModule: PROJECT_FIXTURE, dataDir: dir });
		try {
			let uploads = 0;
			const client = new HostClient(host.url, async (input, init) => {
				if (String(input).endsWith('/api/files')) uploads++;
				return fetch(input, init);
			});
			const initial = await client.connect();
			assert.equal(initial.session, undefined);
			assert.equal(initial.project.name, 'fixture');

			const snapshots: LabSnapshot[] = [];
			const unsubscribe = client.subscribe(snapshot => snapshots.push(snapshot));
			const events = await fetch(`${host.url}/api/events`);
			const eventReader = events.body?.getReader();

			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			await client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'support', subcommand: 'open' });
			await client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'flow', channel: 'channel' });

			const current = snapshots.at(-1);
			assert.ok(current?.session);
			assert.equal(current.session.refs.guild, current.session.guilds[0].id);
			const messageId = current.conversations[`alice:${current.session.refs.channel}`].messages.find(
				item => item.payload.content === 'Panel',
			)?.id;
			assert.ok(messageId);
			await client.act({
				kind: 'user',
				actor: 'alice',
				verb: 'click',
				customId: 'open',
				source: { channel: 'channel', messageRef: messageId, customId: 'open' },
			});
			assert.equal(snapshots.at(-1)?.inspector.actions.at(-1)?.label, 'alice · click open');
			assert.ok(snapshots.at(-1)?.inspector.actions.some(item => item.label === 'alice · slash /support open'));

			// Reloading in a fresh tab adopts the running session.
			const reloaded = await new HostClient(host.url).connect();
			assert.ok(reloaded.session);
			assert.ok(panelIn(reloaded));

			// Binary uploads travel through the configured transport.
			const bytes = new Uint8Array([0, 255, 10, 42]);
			const files = await client.uploadFiles([new File([bytes], 'fixture.bin', { type: 'application/octet-stream' })]);
			assert.equal(uploads, 1);
			assert.deepEqual(new Uint8Array(await (await fetch(files[0].url)).arrayBuffer()), bytes);

			await client.act({ kind: 'admin', op: 'addRole', guild: 'guild', member: 'alice', role: 'ban' });
			assert.ok(
				snapshots
					.at(-1)
					?.session?.actors.find(actor => actor.key === 'alice')
					?.roles[current.session.refs.guild].includes(current.session.refs.ban),
			);

			await assert.rejects(
				client.act({ kind: 'user', actor: 'carol', verb: 'slash', command: 'flow', channel: 'channel' }),
				/cannot view channel/,
			);
			assert.match(snapshots.at(-1)?.error ?? '', /cannot view channel/);
			assert.match(await readEvents(eventReader!, 'session-started'), /session-started/);
			await eventReader?.cancel();
			unsubscribe();

			await fetch(`${host.url}/api/session`, { method: 'DELETE' });
			const idle = await new HostClient(host.url).connect();
			assert.equal(idle.session, undefined);
		} finally {
			await host.close();
		}
	});

	test('clicks, selects, modal close/reopen, ephemeral dismiss, and checkpoint replay preserve creation order', async () => {
		const host = await startHost({ projectModule: PROJECT_FIXTURE, dataDir: await tempDataDir('lab-ui-replay-') });
		try {
			const client = new HostClient(host.url);
			await client.connect();
			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			await client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'flow', channel: 'channel' });
			await client.act({ kind: 'user', actor: 'bob', verb: 'slash', command: 'flow', channel: 'channel' });

			const snapshot = await client.connect();
			const channelId = snapshot.session?.refs.channel ?? '';
			const panels = snapshot.conversations[`alice:${channelId}`].messages.filter(
				item => item.payload.content === 'Panel',
			);
			assert.equal(panels.length, 2);

			await client.act({
				kind: 'user',
				actor: 'alice',
				verb: 'select',
				customId: 'panel-choice',
				values: ['one'],
				source: { channel: 'channel', messageRef: panels[1].id },
			});
			assert.ok(
				(await client.connect()).conversations[`alice:${channelId}`].messages.some(
					item => item.payload.content === `picked:${panels[1].sequence}`,
				),
			);

			const clickFirst = () =>
				client.act({
					kind: 'user',
					actor: 'alice',
					verb: 'click',
					customId: 'open',
					source: { channel: 'channel', messageRef: panels[0].id, customId: 'open' },
				});
			await clickFirst();
			const opened = (await client.connect()).pending.modals.find(item => item.customId === 'answer');
			assert.ok(opened);

			// Closing a modal keeps the bot waiting; clicking its trigger reopens the same instance.
			client.closeModal('alice', 'answer');
			const closed = await waitFor(client, s =>
				s.pending.modals.some(item => item.customId === 'answer' && item.closed),
			);
			assert.ok(closed.closedModals?.includes(opened.interactionId));
			await waitFor(client, s =>
				s.inspector.actions.some(item => item.kind === 'local' && item.label === 'alice · closeModal'),
			);
			await clickFirst();
			const reopened = await client.connect();
			const modal = reopened.pending.modals.find(item => item.customId === 'answer');
			assert.equal(modal?.interactionId, opened.interactionId);
			assert.equal(modal?.closed, false);

			await client.act({
				kind: 'user',
				actor: 'alice',
				verb: 'submitModal',
				customId: 'answer',
				fields: { value: 'yes' },
			});

			// Double-clicking Dismiss sends one action and persists across reload.
			await client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'private-panel', channel: 'channel' });
			const privatePanel = (await client.connect()).conversations[`alice:${channelId}`].messages.find(
				item => item.payload.content === 'private panel',
			);
			assert.ok(privatePanel && privatePanel.visibility === 'ephemeral');
			const actionsBefore = (await client.connect()).log?.entries.length ?? 0;
			await Promise.all([
				client.dismissMessage('alice', channelId, privatePanel),
				client.dismissMessage('alice', channelId, privatePanel),
			]);
			assert.equal(((await client.connect()).log?.entries.length ?? 0) - actionsBefore, 1);
			const reloaded = await new HostClient(host.url).connect();
			assert.equal(
				reloaded.conversations[`alice:${channelId}`].messages.some(item => item.id === privatePanel.id),
				false,
			);
			assert.deepEqual(reloaded.rawInspect?.local?.dismissed.alice, [privatePanel.id]);

			// Checkpoint records sequence-based sources (never ephemeral messageRef) and replays cleanly.
			const checkpoint = await client.saveCheckpoint('ui-replay', [
				{ view: { actor: 'alice', channel: 'channel' }, contains: 'saved:yes' },
				{ view: { actor: 'alice', channel: 'channel' }, contains: `picked:${panels[1].sequence}` },
			]);
			const selected = checkpoint.actions.find(item => item.kind === 'user' && item.verb === 'select');
			assert.ok(selected && selected.kind === 'user' && selected.verb === 'select');
			assert.equal(selected.source.sequence, panels[1].sequence);
			assert.equal(selected.source.messageRef, undefined);
			await client.replayCheckpoint('ui-replay');

			// A new run starts with nothing dismissed or closed.
			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			const fresh = await client.connect();
			assert.deepEqual(fresh.closedModals, []);
			assert.deepEqual(fresh.rawInspect?.local, { dismissed: {} });
		} finally {
			await host.close();
		}
	});

	test('hosted browsers get isolated runs and the catalogue needs none', async () => {
		const { host, origin } = await hostedHostOnFreePort('0123456789abcdef');
		try {
			const tabA = browser(origin);
			const tabB = browser(origin);
			const a = new HostClient(host.url, tabA);
			const b = new HostClient(host.url, tabB);
			const catalogue = await a.connect();
			assert.equal(catalogue.session, undefined);
			assert.equal(catalogue.host?.mode, 'hosted');
			assert.deepEqual(catalogue.host?.run, { state: 'none' });
			assert.deepEqual(await a.listCheckpoints(), []);
			await b.connect();
			await Promise.all([
				a.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} }),
				b.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} }),
			]);
			await a.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'flow', channel: 'channel' });
			assert.ok(panelIn(await a.connect()));
			assert.equal(panelIn(await new HostClient(host.url, tabB).connect()), false);
			await a.saveCheckpoint('mine', []);
			assert.deepEqual(await a.listCheckpoints(), ['mine']);
			assert.deepEqual(await b.listCheckpoints(), []);
			assert.equal(shortRevision('0123456789abcdef'), '0123456');
			assert.equal(shortRevision('0123456789ab-dirty-00ff00ff'), '0123456-dirty-00ff00ff');
		} finally {
			await host.close();
		}
	});
});

// Kept out of the concurrent block: the fixture modal expires 30 ms after opening, so the test must observe it pending first.
test('a close refused after modal timeout undoes the optimistic hide', async () => {
	const host = await startHost({ projectModule: PROJECT_FIXTURE });
	try {
		const client = new HostClient(host.url);
		await client.connect();
		await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
		await client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'short-flow', channel: 'channel' });
		const channelId = (await client.connect()).session?.refs.channel ?? '';
		const panel = (await client.connect()).conversations[`alice:${channelId}`].messages.find(
			item => item.payload.content === 'Short panel',
		);
		assert.ok(panel);
		await client.act({
			kind: 'user',
			actor: 'alice',
			verb: 'click',
			customId: 'open-short',
			source: { channel: 'channel', messageRef: panel.id, customId: 'open-short' },
		});
		const stale = (await client.connect()).pending.modals.find(item => item.customId === 'short-answer');
		assert.ok(stale);
		// The fixture modal times out after 30 ms; leave a wide margin so a loaded host has expired it before closing.
		await new Promise(done => setTimeout(done, 150));
		client.closeModal('alice', 'short-answer');
		assert.ok((await client.connect()).closedModals?.includes(stale.interactionId));
		const settled = await waitFor(client, snapshot => Boolean(snapshot.error));
		assert.equal(settled.closedModals?.includes(stale.interactionId), false);
		const refreshed = await waitFor(client, snapshot => snapshot.pending.modals.length === 0);
		assert.equal(refreshed.closedModals?.length ?? 0, 0);
	} finally {
		await host.close();
	}
});

// Kept out of the concurrent block: the idle-expiry timing must not compete with the other HTTP flows.
test('an expired hosted run ends with a notice and Start creates a new one', async () => {
	const { host, origin } = await hostedHostOnFreePort('rev-a', { idleTtlMs: 150 });
	try {
		const client = new HostClient(host.url, browser(origin));
		await client.connect();
		await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
		await new Promise(done => setTimeout(done, 500));
		await assert.rejects(
			client.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'flow', channel: 'channel' }),
		);
		const ended = await client.connect();
		assert.equal(ended.session, undefined);
		assert.equal(ended.notice, 'Run expired after inactivity.');
		assert.equal(ended.error, undefined);
		assert.deepEqual(ended.host?.run, { state: 'ended', reason: 'expired' });
		await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
		assert.ok((await client.connect()).session);
	} finally {
		await host.close();
	}
});

class FakeEventSource {
	static instances: FakeEventSource[] = [];
	onerror: (() => void) | null = null;
	closed = false;
	private listeners = new Map<string, ((event: { data: string }) => void)[]>();
	constructor(readonly url: string) {
		FakeEventSource.instances.push(this);
	}
	addEventListener(type: string, listener: (event: { data: string }) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	emit(type: string, data: unknown) {
		for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
	}
	close() {
		this.closed = true;
	}
}

class WireEventSource {
	static request: typeof fetch = fetch;
	static instances: WireEventSource[] = [];
	onerror: (() => void) | null = null;
	closed = false;
	private listeners = new Map<string, ((event: { data: string }) => void)[]>();
	private readonly abort = new AbortController();
	constructor(url: string) {
		WireEventSource.instances.push(this);
		void this.read(url);
	}
	private async read(url: string) {
		try {
			const response = await WireEventSource.request(url, { signal: this.abort.signal });
			if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
			const decoder = new TextDecoder();
			let buffer = '';
			for await (const chunk of response.body) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
					const block = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					const type = /^event: (.*)$/m.exec(block)?.[1];
					const data = /^data: (.*)$/m.exec(block)?.[1];
					if (type && data !== undefined) for (const listener of this.listeners.get(type) ?? []) listener({ data });
				}
			}
		} catch {
			// Aborted by close() or refused while no host listens.
		}
		if (!this.closed) this.onerror?.();
	}
	addEventListener(type: string, listener: (event: { data: string }) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	close() {
		this.closed = true;
		this.abort.abort();
	}
}

describe('HostClient EventSource lifecycle', () => {
	test('stream survives StrictMode resubscribe, reopens after close, and clears errors on restart/expiry', async () => {
		const globals = globalThis as { EventSource?: unknown };
		FakeEventSource.instances = [];
		globals.EventSource = FakeEventSource;
		const tick = () => new Promise(done => setTimeout(done, 0));
		const port = await freePort();
		try {
			const first = await hostedHost(port, 'aaaaaaa1111');
			const client = new HostClient(first.host.url, browser(first.origin));
			await client.connect();
			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			const stream = FakeEventSource.instances.at(-1);
			assert.ok(stream && !stream.closed);

			// Immediate unsubscribe + subscribe keeps the same stream; leaving closes it; subscribing again reopens it.
			const sub1 = client.subscribe(() => undefined);
			sub1();
			const sub2 = client.subscribe(() => undefined);
			await tick();
			assert.equal(stream.closed, false);
			sub2();
			await tick();
			assert.equal(stream.closed, true);

			const sub3 = client.subscribe(() => undefined);
			const reopened = FakeEventSource.instances.at(-1);
			assert.ok(reopened && reopened !== stream && !reopened.closed);

			// Lost stream followed by a replacement host reports restart with no lingering error.
			await first.host.close();
			const second = await hostedHost(port, 'aaaaaaa1111');
			try {
				reopened.onerror?.();
				const restarted = await waitFor(client, snapshot => snapshot.notice === 'The preview restarted.');
				assert.equal(restarted.error, undefined);
				assert.equal(restarted.session, undefined);
				assert.ok(reopened.closed);

				await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
				const next = FakeEventSource.instances.at(-1);
				assert.ok(next && next !== reopened);
				next.onerror?.();
				next.emit('session-stopped', { reason: 'expired' });
				const expired = await client.connect();
				assert.equal(expired.notice, 'Run expired after inactivity.');
				assert.equal(expired.error, undefined);
				assert.ok(next.closed);
			} finally {
				sub3();
				await tick();
				await second.host.close();
			}
		} finally {
			delete globals.EventSource;
		}
	});

	test('graceful redeploy and abrupt host kill detect the replacement build and catalogue', async () => {
		const globals = globalThis as { EventSource?: unknown };
		WireEventSource.instances = [];
		globals.EventSource = WireEventSource;
		const port = await freePort();
		const origin = `http://127.0.0.1:${port}`;
		const tab = browser(origin);
		WireEventSource.request = tab;
		const live: LabHost[] = [];
		const client = new HostClient(origin, tab);
		const unsubscribe = client.subscribe(() => undefined);
		const replace = async (revision: string, fixture?: string) => {
			const next = await hostedHost(port, revision, {}, fixture);
			live.push(next.host);
			return next.host;
		};
		const cli = spawn(
			process.execPath,
			[
				resolve(process.cwd(), '../lab/lib/host/cli.js'),
				'--project',
				PROJECT_FIXTURE,
				'--port',
				String(port),
				'--public-origin',
				origin,
				'--access',
				'trusted-proxy',
				'--build-revision',
				'aaaaaaa1111',
				'--data',
				await tempDataDir(),
			],
			{ stdio: ['ignore', 'pipe', 'inherit'] },
		);
		await once(cli.stdout, 'data');
		try {
			// Abrupt SIGKILL triggers stream-lost error, then replacement host is detected on poll.
			await client.connect();
			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			cli.kill('SIGKILL');
			await once(cli, 'exit');
			const lost = await waitFor(client, snapshot => snapshot.error === 'Event stream lost; reconnecting…');
			assert.equal(lost.notice, undefined);

			const second = await replace('bbbbbbb2222', 'hosted.cjs');
			const updated = await waitFor(client, snapshot => /updated/.test(snapshot.notice ?? ''), 6000);
			assert.equal(updated.notice, 'The preview was updated to bbbbbbb.');
			assert.equal(updated.error, undefined);
			assert.equal(updated.host?.build?.revision, 'bbbbbbb2222');
			assert.deepEqual(
				updated.project.scenarios.map(item => item.id),
				['hosted'],
			);

			// Graceful shutdown emits 'The preview stopped.', and Start before the next poll adopts the replacement catalogue.
			await client.start({ scenarioId: 'hosted', params: {}, services: {} });
			await second.close();
			live.splice(live.indexOf(second), 1);
			const stopped = await waitFor(client, snapshot => snapshot.notice === 'The preview stopped.');
			assert.equal(stopped.error, undefined);
			assert.equal(stopped.session, undefined);

			// After a graceful shutdown the watcher finds the replacement host with its build and catalogue.
			const third = await replace('ccccccc3333');
			const redeployed = await waitFor(client, snapshot => /updated to ccccccc/.test(snapshot.notice ?? ''), 6000);
			assert.equal(redeployed.notice, 'The preview was updated to ccccccc.');
			assert.equal(redeployed.error, undefined);
			assert.equal(redeployed.session, undefined);
			assert.equal(redeployed.host?.build?.revision, 'ccccccc3333');
			assert.deepEqual(
				redeployed.project.scenarios.map(item => item.id),
				['flow'],
			);

			// Start right after a redeploy, before the watcher runs, uses the replacement's catalogue.
			await client.start({ scenarioId: 'flow', params: { label: 'Panel' }, services: {} });
			await third.close();
			live.splice(live.indexOf(third), 1);
			await waitFor(client, snapshot => snapshot.notice === 'The preview stopped.');
			await replace('ddddddd4444', 'hosted.cjs');
			await client.start({ scenarioId: 'hosted', params: {}, services: {} });
			const current = await client.connect();
			assert.ok(current.session);
			assert.equal(current.host?.build?.revision, 'ddddddd4444');
			assert.deepEqual(
				current.project.scenarios.map(item => item.id),
				['hosted'],
			);
		} finally {
			unsubscribe();
			if (cli.exitCode === null) cli.kill('SIGKILL');
			for (const host of live) await host.close();
			delete globals.EventSource;
		}
	});
});
