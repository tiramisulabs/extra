import {
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	createAttachmentOption,
	createStringOption,
	createUserOption,
	Declare,
	ModalCommand,
	type ModalContext,
	Options,
	SubCommand,
} from 'seyfert';
import { ChannelType } from 'seyfert/lib/types';
import { assert, describe, expect, test } from 'vitest';
import {
	channelOption,
	idAge,
	mockCommandContext,
	mockComponentContext,
	mockId,
	mockModalContext,
	mockScene,
	resetMockIds,
	richChannel,
	richEmoji,
	richGuild,
	richMember,
	richMessage,
	richRole,
	richUser,
	richVoiceState,
	setupSlipherTesting,
	stubClient,
	stubQueues,
	stubScheduler,
	timestampFrom,
	userOption,
} from '../src';

describe('entity factories and mock IDs', () => {
	test('generate unique IDs, preserve overrides (including null globalName), and mirror CDN/derived getters', () => {
		resetMockIds();
		const first = richUser();
		const second = richUser();
		const defaultGuild = richGuild({ id: 'guild-default' });
		assert.notEqual(first.id, second.id);
		assert.notEqual(first.id, defaultGuild.id);

		const user = richUser({ id: '900000000000000005', username: 'neo', globalName: null, discriminator: '7' });
		assert.equal(user.globalName, null);
		assert.equal(user.global_name, null);
		assert.equal(`${user}`, '<@900000000000000005>');
		assert.equal(user.tag, 'neo#7');
		assert.equal(user.name, 'neo');
		assert.ok(user.createdAt instanceof Date);
		assert.equal(user.bannerURL(), undefined);
		assert.match(richUser({ id: 'u1' }).avatarURL(), /embed\/avatars\/0\.png/);

		const withAssets = richUser({
			id: '5',
			username: 'neo',
			globalName: 'Neo',
			avatar: 'abc',
			banner: 'bh',
			avatarDecorationData: { asset: 'deco' },
		});
		assert.equal(withAssets.tag, 'Neo');
		assert.equal(withAssets.avatarURL(), 'https://cdn.discordapp.com/avatars/5/abc.png');
		assert.equal(withAssets.bannerURL(), 'https://cdn.discordapp.com/banners/5/bh.png');
		assert.equal(withAssets.avatarDecorationURL(), 'https://cdn.discordapp.com/avatar-decoration-presets/deco.png');

		const withIcon = richGuild({ id: 'guild-one', name: 'Seyfert', icon: 'icon-one' });
		assert.equal(defaultGuild.iconURL(), undefined);
		assert.equal(withIcon.iconURL(), 'https://cdn.discordapp.com/icons/guild-one/icon-one.png');
		assert.equal(
			withIcon.iconURL({ extension: 'webp', size: 128 }),
			'https://cdn.discordapp.com/icons/guild-one/icon-one.webp?size=128',
		);
		withIcon.icon = 'updated-icon';
		assert.equal(withIcon.iconURL(), 'https://cdn.discordapp.com/icons/guild-one/updated-icon.png');

		const member = richMember({ user, roles: ['admin'], nick: 'Trinity' });
		assert.equal(member.id, user.id);
		assert.equal(member.displayName, 'Trinity');
		assert.deepEqual([...member.roles.keys], ['admin']);
		assert.equal(richMember().hasTimeout, false);
		assert.equal(
			typeof richMember({ communicationDisabledUntil: new Date(Date.now() + 60_000).toISOString() }).hasTimeout,
			'number',
		);
		assert.equal(
			richMember({ communicationDisabledUntil: new Date(Date.now() - 60_000).toISOString() }).hasTimeout,
			false,
		);

		const guildMsg = richMessage({ id: '5', channelId: '3', guildId: '9', content: 'hi', author: user });
		assert.equal(guildMsg.url, 'https://discord.com/channels/9/3/5');
		assert.equal(guildMsg.user, guildMsg.author);
		assert.equal(guildMsg.channel_id, '3');
		const dmMsg = richMessage({ id: '5', channelId: '3', guildId: null });
		assert.equal(dmMsg.url, 'https://discord.com/channels/@me/3/5');
		assert.equal('guildId' in dmMsg, false);
		assert.equal('guild_id' in dmMsg, false);
	});

	test('richChannel implements seyfert type-guards from channel type', () => {
		const text = richChannel({ id: '5', guildId: '9', type: ChannelType.GuildText });
		assert.equal(`${text}`, '<#5>');
		assert.equal(text.url, 'https://discord.com/channels/9/5');
		assert.equal(text.isTextGuild(), true);
		assert.equal(text.isGuildTextable(), true);
		assert.equal(text.isVoice(), false);
		assert.equal(text.is(['GuildText', 'GuildVoice']), true);

		const voice = richChannel({ type: ChannelType.GuildVoice });
		assert.equal(voice.isVoice(), true);
		assert.equal(voice.isGuildTextable(), true);
		assert.equal(voice.is(['GuildText']), false);

		assert.equal(richChannel({ type: ChannelType.GuildCategory }).isGuildTextable(), false);
		const dm = richChannel({ type: ChannelType.DM, guildId: null });
		assert.equal(dm.isDM(), true);
		assert.equal(dm.isGuildTextable(), false);
	});

	test('member.roles manages keys, list, highest, permissions, mutations, and missing roleData error', async () => {
		const member = richMember({
			roles: ['r1', 'r2'],
			guildId: 'g1',
			roleData: [
				{ id: 'r1', permissions: '8', position: 2 },
				{ id: 'r2', permissions: '0', position: 5 },
			],
		});

		assert.deepEqual([...member.roles.keys], ['r1', 'r2', 'g1']);
		assert.deepEqual(
			(await member.roles.list()).map(r => r.id),
			['r1', 'r2'],
		);
		assert.equal((await member.roles.highest())?.id, 'r2');
		assert.equal((await member.roles.permissions()).has('Administrator'), true);
		await member.roles.add('r3');
		assert.ok(member.roles.keys.includes('r3'));
		await member.roles.remove('r1');
		assert.ok(!member.roles.keys.includes('r1'));

		await expect(richMember({ roles: ['r1'] }).roles.list()).rejects.toThrow(/no role source/);
	});

	test('richRole, richEmoji, richVoiceState, and interaction option payloads mirror seyfert shapes', () => {
		const role = richRole({ id: '5', permissions: '8' });
		assert.equal(`${role}`, '<@&5>');
		assert.equal(role.permissions.has('Administrator'), true);

		const emoji = richEmoji({ id: '5', name: 'smile' });
		assert.equal(`${emoji}`, '<:smile:5>');
		assert.equal(richEmoji({ id: '5', name: 'wave', animated: true }).toString(), '<a:wave:5>');
		assert.equal(emoji.url(), 'https://cdn.discordapp.com/emojis/5.png');

		const voice = richVoiceState({ selfMute: true, deaf: true });
		assert.equal(voice.isMuted, true);
		assert.equal(voice.isDeafened, true);
		assert.equal(voice.isStreaming, false);

		const user = richUser({ id: 'factory-user', username: 'socram', globalName: 'Socram' });
		const channel = richChannel({ id: 'factory-channel', guildId: 'factory-guild' });
		assert.deepEqual(userOption(user).resolved?.users?.['factory-user'], user);
		const resolvedChannel = channelOption(channel).resolved?.channels?.['factory-channel'] as
			| { guild_id?: string; permissions?: string }
			| undefined;
		assert.equal(resolvedChannel?.guild_id, 'factory-guild');
		assert.equal(typeof resolvedChannel?.permissions, 'string');
	});

	test('resetMockIds and time-aware mockId validate inputs and stay isolated from sequence counter', () => {
		assert.throws(() => resetMockIds(1.5), TypeError);
		assert.throws(() => resetMockIds('1.5'), TypeError);
		assert.throws(() => resetMockIds('abc'), TypeError);
		assert.throws(() => mockId({ at: 'not-a-date' }), TypeError);

		resetMockIds(' 42 ');
		const at = new Date('2024-03-01T12:00:00.000Z');
		const pinned1 = mockId({ at });
		const pinned2 = mockId({ at });
		assert.equal(timestampFrom(pinned1), at.getTime());
		assert.notEqual(pinned1, pinned2);

		const aged = mockId({ age: '13d' });
		const thirteenDays = 13 * 24 * 60 * 60 * 1000;
		assert.ok(idAge(aged) >= thirteenDays - 2000 && idAge(aged) <= thirteenDays + 2000);

		// Time-pinned IDs did not disturb seq 42.
		assert.equal(richUser().id, '661720242761760810');
	});
});

describe('mockCommandContext', () => {
	test('captures/clears responses and mirrors guild, partial channel, and DM shapes', async () => {
		const guild = richGuild({ id: 'guild-1' });
		const channel = richChannel({ id: 'channel-1', guildId: guild.id });
		const ctx = mockCommandContext({ commandName: 'ping', userId: '1', guild, channel });

		await ctx.write({ content: 'pong' });
		await ctx.editOrReply({ content: 'edited' });
		await ctx.followup('done');
		assert.equal(ctx.command.name, 'ping');
		assert.equal(ctx.author.id, '1');
		assert.deepEqual(ctx.responses, [{ content: 'pong' }, { content: 'edited' }, 'done']);
		assert.equal(ctx.lastResponse(), 'done');
		assert.equal(await ctx.guild(), guild);
		assert.equal(await ctx.channel(), channel);

		ctx.clearResponses();
		assert.deepEqual(ctx.responses, []);
		assert.equal(ctx.lastResponse(), undefined);

		const partialCtx = mockCommandContext({ channel: { id: 'c1', type: ChannelType.GuildText } });
		const filled = await partialCtx.channel();
		assert.equal(filled.id, 'c1');
		assert.equal(filled.position, 0);
		assert.equal(filled.isGuildTextable(), true);

		const dmCtx = mockCommandContext({ guild: null, guildId: '2', member: richMember() });
		assert.equal(await dmCtx.guild(), null);
		assert.equal(dmCtx.guildId, undefined);
		assert.equal(dmCtx.member, null);
		assert.equal((await dmCtx.channel()).guildId, null);
	});

	test('shares integration stubs for logger, queues, and scheduler across ctx and client', async () => {
		const ctx = mockCommandContext();
		ctx.logger.add({ command: 'ping' });
		ctx.client.logger.info('ran');
		await ctx.client.queues.get('welcome').add('send', { userId: ctx.author.id }, { delay: '5s' });
		ctx.client.scheduler.add('reminder', '30m', () => undefined);

		assert.equal(ctx.client.logger, ctx.logger);
		assert.equal(ctx.client.queues, ctx.queues);
		assert.equal(ctx.client.scheduler, ctx.scheduler);
		assert.deepEqual(ctx.logger.entries.at(-1), { level: 'info', args: ['ran'] });
		assert.deepEqual(ctx.logger.currentContext, { command: 'ping' });
		assert.equal(ctx.queues.get('welcome').jobs.at(-1)?.name, 'send');
		assert.equal(ctx.scheduler.tasks.at(-1)?.name, 'reminder');
	});

	test('binds Command/SubCommand classes with typed options, minimal entity mocks, extra params, and error propagation', async () => {
		const banOptions = { reason: createStringOption({ description: 'why', required: true }) };
		@Declare({ name: 'ban', description: 'bans a user' })
		@Options(banOptions)
		class BanCommand extends Command {
			async run(ctx: CommandContext<typeof banOptions>, _meta?: { requestId: string }) {
				await ctx.editOrReply({ content: `Banned: ${ctx.options.reason}` });
			}
		}
		const banCtx = mockCommandContext(BanCommand, { options: { reason: 'spam' } });
		await banCtx.run();
		expect(banCtx.command.name).toBe('ban');
		expect(banCtx.lastResponse()).toMatchObject({ content: 'Banned: spam' });

		const entityOpts = {
			who: createUserOption({ description: 'u', required: true }),
			file: createAttachmentOption({ description: 'f', required: true }),
		};
		@Declare({ name: 'report', description: 'reports' })
		@Options(entityOpts)
		class ReportSub extends SubCommand {
			async run(ctx: CommandContext<typeof entityOpts>) {
				await ctx.editOrReply({ content: `${ctx.options.who.id}:${ctx.options.file.url}` });
			}
		}
		const subCtx = mockCommandContext(ReportSub, {
			options: { who: { id: 'u1' }, file: { url: 'https://cdn/x.png' } },
		});
		await subCtx.run();
		expect(subCtx.command.name).toBe('report');
		expect(subCtx.lastResponse()).toMatchObject({ content: 'u1:https://cdn/x.png' });

		@Declare({ name: 'boom', description: 'throws' })
		class BoomCommand extends Command {
			async run() {
				throw new Error('boom');
			}
		}
		await expect(mockCommandContext(BoomCommand).run()).rejects.toThrow('boom');
		await expect(mockCommandContext({ commandName: 'sink' }).run()).rejects.toThrow(/no command bound/);
	});
});

describe('component, modal, and scene contexts', () => {
	test('class-bound mockComponentContext and mockModalContext derive metadata, filter, and run', async () => {
		class GatedButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId === 'go';
			}
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: `clicked:${ctx.customId}` });
			}
		}
		class GatedModal extends ModalCommand {
			customId = 'form';
			filter(ctx: ModalContext) {
				return ctx.customId === 'form';
			}
			async run(ctx: ModalContext) {
				await ctx.write({ content: `submitted:${ctx.customId}` });
			}
		}
		class UngatedButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'go';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: `ungated:${ctx.customId}` });
			}
		}

		const button = mockComponentContext(GatedButton);
		expect(await button.filter({ customId: 'go' })).toBe(true);
		expect(await button.filter({ customId: 'nope' })).toBe(false);
		const btnCtx = await button.run({ customId: 'go' });
		expect(btnCtx.componentType).toBe('Button');
		expect(btnCtx.lastResponse()).toMatchObject({ content: 'clicked:go' });

		const ungated = mockComponentContext(UngatedButton);
		expect(await ungated.filter({ customId: 'go' })).toBe(true);
		expect(await ungated.filter({ customId: 'other' })).toBe(false);
		expect((await ungated.run()).lastResponse()).toMatchObject({ content: 'ungated:go' });

		const modal = mockModalContext(GatedModal);
		expect(await modal.filter({ customId: 'form' })).toBe(true);
		expect(await modal.filter({ customId: 'other' })).toBe(false);
		const modalCtx = await modal.run();
		expect(modalCtx.lastResponse()).toMatchObject({ content: 'submitted:form' });
	});

	test('standalone component and modal contexts capture writes, updates, deferUpdate, and fields', async () => {
		const comp = mockComponentContext({ customId: 'confirm', values: ['a', 'b'] });
		await comp.write({ content: 'created' });
		await comp.update({ content: 'updated' });
		await comp.deferUpdate();
		assert.deepEqual(comp.interaction.values, ['a', 'b']);
		assert.deepEqual(comp.responses, [{ content: 'created' }, { content: 'updated' }]);
		assert.equal(comp.deferredUpdate, true);

		const modal = mockModalContext({ customId: 'profile', fields: { username: 'neo' } });
		await modal.write({ content: modal.interaction.getInputValue('username', true) });
		assert.equal(modal.interaction.getInputValue('username'), 'neo');
		assert.throws(() => modal.interaction.getInputValue('missing', true), /missing/);
		assert.deepEqual(modal.responses, [{ content: 'neo' }]);
	});

	test('mockScene wires guild, DM, and class-bound command scenes', async () => {
		const guildScene = mockScene({ options: { foo: 1 } });
		assert.equal(guildScene.channel.guildId, guildScene.guild?.id);
		assert.equal(guildScene.member?.user, guildScene.user);
		assert.equal(guildScene.ctx.author, guildScene.user);

		const dmScene = mockScene({ guild: null });
		assert.equal(dmScene.guild, null);
		assert.equal(dmScene.member, null);
		assert.equal(dmScene.channel.guildId, null);

		const banOptions = { reason: createStringOption({ description: 'why', required: true }) };
		@Declare({ name: 'ban', description: 'bans' })
		@Options(banOptions)
		class BanCommand extends Command {
			async run(ctx: CommandContext<typeof banOptions>) {
				await ctx.editOrReply({ content: `Banned ${ctx.options.reason}` });
			}
		}
		const cmdScene = mockScene(BanCommand, { options: { reason: 'spam' }, guildId: '42' });
		expect(cmdScene.guild?.id).toBe('42');
		await cmdScene.ctx.run();
		expect(cmdScene.ctx.lastResponse()).toMatchObject({ content: 'Banned spam' });
	});
});

describe('standalone stubs and setupSlipherTesting', () => {
	test('stubQueues, stubScheduler, and stubClient record calls and guard ambiguous queue.add', async () => {
		const queues = stubQueues();
		const queue = queues.get('email');
		assert.equal(queue, queues.get('email'));

		for (const options of [
			{ id: 'custom' },
			{ delay: '5s' },
			{ attempts: 2 },
			{ priority: 1 },
			{ retryDelay: '1s' },
			{ delay: '5s', priority: 1 },
		]) {
			await expect(queue.add('send', options)).rejects.toThrow(/Ambiguous queue\.add\(\) call/);
		}
		assert.equal(queue.jobs.length, 0);

		for (const payload of [{ delay: '5s', timeout: 1000 }, {}, [], { message: 'hello' }]) {
			const accepted = await queue.add('send', payload);
			assert.equal(accepted.name, 'send');
			assert.deepEqual(accepted.payload, payload);
			assert.deepEqual(accepted.data, payload);
			assert.equal(accepted.options, undefined);
		}

		const job = await queue.add('send', { delay: '5s' }, { id: 'job-1' });
		assert.equal(job.name, 'send');
		assert.deepEqual(job.payload, { delay: '5s' });
		assert.deepEqual(job.options, { id: 'job-1' });
		assert.equal(queue.jobs.at(-1), job);

		const scheduler = stubScheduler();
		assert.equal(scheduler.add('heartbeat', '5m', () => undefined).name, 'heartbeat');

		const client = stubClient({ queues, botId: 'bot-1', applicationId: 'app-1', extra: { custom: 1 } });
		assert.equal(client.queues, queues);
		assert.equal(client.botId, 'bot-1');
		assert.equal(client.custom, 1);
	});

	test('setupSlipherTesting registers a beforeEach that resets ids and is a no-op without a hook', () => {
		const original = (globalThis as { beforeEach?: unknown }).beforeEach;
		try {
			let registered: (() => void) | undefined;
			(globalThis as { beforeEach?: (fn: () => void) => void }).beforeEach = fn => {
				registered = fn;
			};
			setupSlipherTesting();
			assert.equal(typeof registered, 'function');

			resetMockIds();
			const firstAtStart = richUser().id;
			resetMockIds(500);
			richUser();
			registered?.();
			assert.equal(richUser().id, firstAtStart);

			(globalThis as { beforeEach?: unknown }).beforeEach = undefined;
			assert.doesNotThrow(() => setupSlipherTesting());
		} finally {
			(globalThis as { beforeEach?: unknown }).beforeEach = original;
		}
	});
});
