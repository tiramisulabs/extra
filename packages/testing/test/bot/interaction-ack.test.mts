import { Command, type CommandContext, ComponentCommand, type ComponentContext, Declare } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { TEST_APPLICATION_ID } from '../../src/bot/constants';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError, seedGuildFixture } from './_setup';

describe('interaction acknowledgement and callback validation', () => {
	const interactionTokenFromLastCallback = (bot: Awaited<ReturnType<typeof createMockBot>>) => {
		const action = [...bot.restCalls()]
			.reverse()
			.find(entry => /\/interactions\/[^/]+\/[^/]+\/callback$/.test(entry.route));
		const token = action?.route.match(/\/interactions\/[^/]+\/([^/]+)\/callback$/)?.[1];
		if (!token) throw new Error('expected recorded interaction callback token');
		return token;
	};

	test('rejects followup/edit before ack, double ack, and invalid callback type on slash commands', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('ack');

		@Declare({ name: 'fu', description: 'followup with no prior reply' })
		class FollowupFirst extends Command {
			async run(ctx: CommandContext) {
				await ctx.followup({ content: 'oops' });
			}
		}

		@Declare({ name: 'ed', description: 'edit @original with no prior reply' })
		class EditFirst extends Command {
			async run(ctx: CommandContext) {
				await ctx.editResponse({ content: 'oops' });
			}
		}

		@Declare({ name: 'dbl', description: 'acks twice via the raw callback route' })
		class DoubleAck extends Command {
			async run(ctx: CommandContext) {
				const { id, token } = ctx.interaction;
				await ctx.client.proxy
					.interactions(id)(token)
					.callback.post({ body: { type: 4, data: { content: 'one' } } });
				await ctx.client.proxy
					.interactions(id)(token)
					.callback.post({ body: { type: 4, data: { content: 'two' } } });
			}
		}

		@Declare({ name: 'badcb', description: 'posts a type-7 update callback from a slash command' })
		class BadCallback extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.proxy
					.interactions(ctx.interaction.id)(ctx.interaction.token)
					.callback.post({ body: { type: 7 } });
			}
		}

		await using bot = await createMockBot({
			commands: [FollowupFirst, EditFirst, DoubleAck, BadCallback],
			world,
		});
		const target = { guildId: guild.id, channel, user: actor.user };

		await expectDiscordError(bot.slash({ name: 'fu', ...target }), DiscordErrors.UnknownWebhook);
		await expectDiscordError(bot.slash({ name: 'ed', ...target }), DiscordErrors.UnknownMessage);
		await expectDiscordError(bot.slash({ name: 'dbl', ...target }), DiscordErrors.AlreadyAcknowledged);
		expect(bot.world.query.channel({ id: channel.id })?.messages.map(m => m.content)).toEqual(['one']);
		await expectDiscordError(
			bot.slash({ name: 'badcb', ...target }),
			DiscordErrors.InvalidFormBody,
			/message update callbacks are only valid for component or modal/,
		);
	});

	test('interaction webhook routes reject wrong application ids and unknown tokens', async () => {
		@Declare({ name: 'app-id', description: 'Replies once' })
		class AppIdCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'ok' });
			}
		}

		await using bot = await createMockBot({ commands: [AppIdCommand], applicationId: 'real-app' });
		await bot.slash({ name: 'app-id' });
		const token = interactionTokenFromLastCallback(bot);

		await expectDiscordError(
			bot.rest.request('GET', `/webhooks/wrong-app/${token}/messages/@original`),
			DiscordErrors.UnknownWebhook,
		);
		for (const [method, path, body] of [
			['GET', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/@original`, undefined],
			['PATCH', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/@original`, { content: 'x' }],
			['DELETE', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/@original`, undefined],
			['GET', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/followup-id`, undefined],
			['PATCH', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/followup-id`, { content: 'x' }],
			['DELETE', `/webhooks/${TEST_APPLICATION_ID}/ghost-token/messages/followup-id`, undefined],
		] as const) {
			await expectDiscordError(
				bot.rest.request(method, path, body ? { body } : undefined),
				DiscordErrors.UnknownWebhook,
			);
		}
	});

	test('deleting @original or its channel tombstones @original for fetch and edit routes', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('del-orig');
		const channel2 = world.registerChannel(guild.id, { id: 'del-orig-chan-2' });

		@Declare({ name: 'reply-once', description: 'Replies once' })
		class ReplyOnce extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'ok' });
			}
		}

		await using bot = await createMockBot({ commands: [ReplyOnce], world, applicationId: 'real-app' });

		await bot.slash({ name: 'reply-once', guildId: guild.id, channel, user: actor.user });
		const token1 = interactionTokenFromLastCallback(bot);
		await bot.rest.request('DELETE', `/webhooks/real-app/${token1}/messages/@original`);
		await expectDiscordError(
			bot.rest.request('GET', `/webhooks/real-app/${token1}/messages/@original`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/webhooks/real-app/${token1}/messages/@original`, { body: { content: 'again' } }),
			DiscordErrors.UnknownMessage,
		);

		await bot.slash({ name: 'reply-once', guildId: guild.id, channel: channel2, user: actor.user });
		const token2 = interactionTokenFromLastCallback(bot);
		await bot.rest.request('DELETE', `/channels/${channel2.id}`);
		await expectDiscordError(
			bot.rest.request('GET', `/webhooks/real-app/${token2}/messages/@original`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/webhooks/real-app/${token2}/messages/@original`, { body: { content: 'again' } }),
			DiscordErrors.UnknownMessage,
		);
	});

	test('deferUpdate and update followed by editOrReply both edit the source message in place', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'du-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'du-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'du-chan' });
		world.registerMessage(channel.id, {
			id: 'src-msg',
			content: 'page 1',
			components: [
				{
					type: 1,
					components: [
						{ type: 2, style: 1, label: 'Next', custom_id: 'next' },
						{ type: 2, style: 1, label: 'Go', custom_id: 'go' },
					],
				},
			],
		});

		class NextButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId === 'next';
			}
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.deferUpdate();
				await ctx.editOrReply({ content: 'page 2' });
			}
		}

		class GoButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId === 'go';
			}
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.update({ content: 'page 3' });
				await ctx.editOrReply({ content: 'page 4' });
			}
		}

		await using bot = await createMockBot({ components: [NextButton, GoButton], world });
		const before = bot.world.query.channel({ guildId: guild.id, id: 'du-chan' })?.messages.length ?? 0;

		await bot.clickButton('next', { source: 'src-msg', user: actor.user });
		expect(bot.world.query.channel({ guildId: guild.id, id: 'du-chan' })?.messages).toHaveLength(before);
		expect(bot.world.query.message({ channelId: channel.id, id: 'src-msg' })?.content).toBe('page 2');

		await bot.clickButton('go', { source: 'src-msg', user: actor.user });
		expect(bot.world.query.channel({ guildId: guild.id, id: 'du-chan' })?.messages).toHaveLength(before);
		expect(bot.world.query.message({ channelId: channel.id, id: 'src-msg' })?.content).toBe('page 4');
	});
});
