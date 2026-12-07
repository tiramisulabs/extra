import { Command, type CommandContext, createEvent, Declare } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiMember, apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError } from './_setup';

describe('webhooks (standalone CRUD, execution, and harvesting)', () => {
	test('create, fetch, listFromGuild, edit, delete and token-mismatch rejection', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'wh-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'wh-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'wh-chan' });
		world.registerWebhook(channel.id, { id: 'real-wh', token: 'real-tok', name: 'old' });

		@Declare({ name: 'crud-webhook', description: 'exercises webhook CRUD' })
		class CrudWebhook extends Command {
			async run(ctx: CommandContext) {
				const created = await ctx.client.webhooks.create(channel.id, { name: 'logs' });
				const fetchedCreated = await ctx.client.webhooks.fetch(created.id, created.token);
				const guildList = await ctx.client.webhooks.listFromGuild(ctx.guildId ?? '');
				const fetchedReal = await ctx.client.webhooks.fetch('real-wh', 'real-tok');
				await ctx.client.webhooks.edit('real-wh', { name: 'new' }, { token: 'real-tok' });
				await ctx.write({
					content: `${created.id}:${fetchedCreated.name}:${fetchedReal.name}:${guildList.map(w => w.id).join(',')}`,
				});
			}
		}

		@Declare({ name: 'del-webhook', description: 'deletes a webhook' })
		class DelWebhook extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.webhooks.delete('real-wh', { token: 'real-tok' });
				await ctx.write({ content: 'gone' });
			}
		}

		await using bot = await createMockBot({ commands: [CrudWebhook, DelWebhook], world });
		const res = await bot.slash({ name: 'crud-webhook', guildId: guild.id, channel, user: actor.user });
		expect(res.content).toContain('wh-wh-chan:logs:old:');
		expect(res.content).toContain('real-wh');
		expect(bot.world.query.webhook({ id: 'real-wh' })?.name).toBe('new');

		for (const [method, body] of [
			['GET', undefined],
			['POST', { content: 'wrong token' }],
			['PATCH', { name: 'wrong token' }],
			['DELETE', undefined],
		] as const) {
			await expectDiscordError(
				bot.rest.request(method, '/webhooks/real-wh/bad-token', body ? { body } : undefined),
				DiscordErrors.UnknownWebhook,
			);
		}

		await bot.slash({ name: 'del-webhook', guildId: guild.id, channel, user: actor.user });
		expect(bot.world.query.webhook({ id: 'real-wh' })).toBeUndefined();
	});

	test('command webhook execution lands in the target channel view (not reply) and supports editMessage', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'wh-exec-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'wh-exec-actor' }) });
		const dispatch = world.registerChannel(guild.id, { id: 'wh-dispatch' });
		const logChannel = world.registerChannel(guild.id, { id: 'mod-log', name: 'mod-log' });
		world.registerWebhook(logChannel.id, { id: 'exec-wh', token: 'exec-tok' });

		@Declare({ name: 'report', description: 'logs via webhook and edits it' })
		class Report extends Command {
			async run(ctx: CommandContext) {
				const message = await ctx.client.webhooks.writeMessage('exec-wh', 'exec-tok', {
					body: { embeds: [{ title: 'Report', description: 'spammer reported' }] },
				});
				await ctx.client.webhooks.editMessage('exec-wh', 'exec-tok', {
					messageId: message?.id ?? '',
					body: { content: 'edited' },
				});
				await ctx.write({ content: 'done' });
			}
		}

		await using bot = await createMockBot({ commands: [Report], world });
		const res = await bot.slash({ name: 'report', guildId: guild.id, channel: dispatch, user: actor.user });
		expect(res.content).toBe('done');
		const log = bot.world.query.channel({ guildId: guild.id, id: 'mod-log' })?.lastMessage;
		expect(log?.embeds[0]).toMatchObject({ title: 'Report', description: 'spammer reported' });
		expect(log?.content).toBe('edited');
	});

	test('events logging via synthesized and world-registered snowflake webhooks are harvested into emit result and channel view', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'wh-evt-guild' });
		const joinLog = world.registerChannel(guild.id, { id: 'join-log', name: 'join-log' });
		const seededLog = world.registerChannel(guild.id, { id: 'seeded-log', name: 'seeded-log' });
		const seededWebhook = world.registerWebhook(seededLog.id, { name: 'seeded' });
		expect(seededWebhook.id).not.toMatch(/^wh-/);

		const onJoin = createEvent({
			data: { name: 'guildMemberAdd' },
			async run(member, client) {
				const created = await client.webhooks.create(joinLog.id, { name: 'joins' });
				if (created.token) {
					await client.webhooks.writeMessage(created.id, created.token, {
						body: { embeds: [{ title: 'Joined', description: member.user.username }] },
					});
				}
				await client.webhooks.writeMessage(seededWebhook.id, seededWebhook.token as string, {
					body: { embeds: [{ title: 'Seeded log', description: member.user.username }] },
				});
			},
		});

		await using bot = await createMockBot({ events: [onJoin], world });
		const res = await bot.emit('GUILD_MEMBER_ADD', {
			guild_id: guild.id,
			...apiMember({ user: apiUser({ username: 'newbie' }) }),
		});

		expect(res.embeds).toEqual([
			expect.objectContaining({ title: 'Joined', description: 'newbie' }),
			expect.objectContaining({ title: 'Seeded log', description: 'newbie' }),
		]);
		expect(bot.world.query.channel({ guildId: guild.id, id: 'join-log' })?.lastMessage?.embeds[0]).toMatchObject({
			title: 'Joined',
		});
		expect(bot.world.query.channel({ guildId: guild.id, id: 'seeded-log' })?.lastMessage?.embeds[0]).toMatchObject({
			title: 'Seeded log',
		});
	});
});
