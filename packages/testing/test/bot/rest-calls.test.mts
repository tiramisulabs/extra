import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	Declare,
	ModalCommand,
	type ModalContext,
} from 'seyfert';
import { ButtonStyle, InteractionResponseType, InteractionType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { apiUser, createMockBot, DiscordErrors, mockWorld, Routes, rendered } from '../../src';
import { expectDiscordError } from './_setup';

describe('restCalls', () => {
	@Declare({ name: 'write-once', description: 'Writes one REST message' })
	class WriteOnceCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write('rest-calls-channel', { content: 'only' });
		}
	}

	@Declare({ name: 'write-twice', description: 'Writes two REST messages' })
	class WriteTwiceCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write('rest-calls-channel', { content: 'first' });
			await ctx.client.messages.write('rest-calls-channel', { content: 'second' });
		}
	}

	@Declare({ name: 'actor-write', description: 'Writes one actor-specific REST message' })
	class ActorWriteCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write(`actor-${ctx.author.id}`, { content: ctx.author.id });
		}
	}

	@Declare({ name: 'actor-panel', description: 'Writes before and after user input' })
	class ActorPanelCommand extends Command {
		async run(ctx: CommandContext) {
			const row = new ActionRow<Button>().setComponents([
				new Button().setCustomId('rest-calls-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
			]);
			const message = await ctx.write({ content: `panel:${ctx.author.id}`, components: [row] }, true);
			const click = await message.createComponentCollector().waitFor('rest-calls-continue');
			if (click) await click.write({ content: `done:${click.user.id}`, components: [] });
		}
	}

	@Declare({ name: 'callback-response', description: 'Writes an interaction callback response' })
	class CallbackResponseCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'callback response' }, true);
		}
	}

	test('returns ordered snapshots, typed route params, full journal, reset clearing, and close retention', async () => {
		const bot = await createMockBot({ commands: [WriteOnceCommand, WriteTwiceCommand] });
		const alice = bot.actor({ user: apiUser({ id: 'alice' }) });

		await alice.slash({ name: 'write-once' });
		expect(bot.restCalls(Routes.ban)).toEqual([]);
		const [single] = bot.restCalls(Routes.createMessage);
		const channelId: string | undefined = single?.params.channelId;
		expect(channelId).toBe('rest-calls-channel');

		const previous = bot.restCalls(Routes.createMessage);
		const sameStep = bot.restCalls(Routes.createMessage);
		expect(sameStep).not.toBe(previous);
		expect(sameStep[0]).not.toBe(previous[0]);

		await alice.slash({ name: 'write-twice' });
		expect(bot.restCalls(Routes.createMessage).map(call => call.body?.content)).toEqual(['only', 'first', 'second']);
		expect(previous.map(call => call.body?.content)).toEqual(['only']);
		expect(bot.restCalls().map(call => `${call.method} ${call.route}`)).toEqual([
			'POST /channels/rest-calls-channel/messages',
			'POST /channels/rest-calls-channel/messages',
			'POST /channels/rest-calls-channel/messages',
		]);

		await bot.reset();
		expect(bot.restCalls()).toEqual([]);
		expect(alice.restCalls()).toEqual([]);

		await alice.slash({ name: 'write-once' });
		await bot.close();
		expect(bot.restCalls(Routes.createMessage).map(call => call.body?.content)).toEqual(['only']);
		expect(alice.restCalls(Routes.createMessage).map(call => call.body?.content)).toEqual(['only']);
	});

	test('isolates actor histories across normal, resumed, and synthetic steps while bot keeps global order', async () => {
		class PanelButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'synthetic-panel:confirm';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.client.messages.write('synthetic-history', { content: `clicked:${ctx.author.id}` });
				await ctx.write({ content: `panel:${ctx.author.id}` });
			}
		}

		class PanelModal extends ModalCommand {
			customId = 'synthetic-panel:feedback';
			async run(ctx: ModalContext) {
				await ctx.write({ content: `feedback:${ctx.interaction.user.id}` });
			}
		}

		await using bot = await createMockBot({
			commands: [ActorWriteCommand, WriteOnceCommand, ActorPanelCommand],
			components: [PanelButton, PanelModal],
		});
		const alice = bot.actor({ user: apiUser({ id: 'alice' }) });
		const bob = bot.actor({ user: apiUser({ id: 'bob' }) });
		const panelist = bot.actor({ user: apiUser({ id: 'panelist' }), allowSyntheticSource: true });

		await alice.slash({ name: 'actor-write' });
		await bob.slash({ name: 'actor-write' });
		await bot.actor({ session: false }).slash({ name: 'write-once' });
		await bot.rest.call(Routes.createMessage, { channelId: 'direct-rest' }, { body: { content: 'direct' } });

		const messages = bot.restCalls(Routes.createMessage);
		expect(messages.map(call => call.body?.content)).toEqual(['alice', 'bob', 'only', 'direct']);
		expect(messages.map(call => call.seq)).toEqual([...messages.map(call => call.seq)].sort((a, b) => a - b));
		expect(alice.restCalls(Routes.createMessage).map(call => call.params.channelId)).toEqual(['actor-alice']);
		expect(bob.restCalls(Routes.createMessage).map(call => call.params.channelId)).toEqual(['actor-bob']);
		rendered(alice).get.message({ content: 'alice' });
		rendered(bob).get.message({ content: 'bob' });

		await alice.slash({ name: 'actor-panel' });
		await alice.clickButton('rest-calls-continue');
		const callbacks = alice.restCalls(Routes.interactionCallback);
		expect(callbacks[0]?.response).toMatchObject({
			interaction: { id: expect.any(String), type: 2 },
			resource: { type: 4, message: { content: 'panel:alice' } },
		});
		expect(
			callbacks.map(call => {
				const data = call.body && 'data' in call.body ? call.body.data : undefined;
				return data && 'content' in data ? data.content : undefined;
			}),
		).toEqual(['panel:alice', 'done:alice']);

		await panelist.clickButton('synthetic-panel:confirm');
		expect(panelist.restCalls(Routes.createMessage).map(call => call.body?.content)).toEqual(['clicked:panelist']);
		rendered(panelist).get.message({ content: 'panel:panelist' });
		await panelist.submitModal('synthetic-panel:feedback', { rating: '5' });
		expect(
			panelist.restCalls(Routes.interactionCallback).map(call => {
				const data = call.body && 'data' in call.body ? call.body.data : undefined;
				return data && 'content' in data ? data.content : undefined;
			}),
		).toEqual(['panel:panelist', 'feedback:panelist']);
	});

	test('attributes late and out-of-order detached causal REST to the owning actor without mutating earlier snapshots', async () => {
		let releaseLate!: () => void;
		const lateGate = new Promise<void>(resolve => {
			releaseLate = resolve;
		});
		let releaseOld!: () => void;
		const oldGate = new Promise<void>(resolve => {
			releaseOld = resolve;
		});

		@Declare({ name: 'detached-late', description: 'Detached REST released before next step' })
		class DetachedLate extends Command {
			async run(ctx: CommandContext) {
				void lateGate.then(() => ctx.client.messages.write(`late-${ctx.author.id}`, { content: 'late' }));
			}
		}

		@Declare({ name: 'detached-old', description: 'Detached REST released after next step' })
		class DetachedOld extends Command {
			async run(ctx: CommandContext) {
				void oldGate.then(() => ctx.client.messages.write(`old-${ctx.author.id}`, { content: 'old' }));
			}
		}

		await using bot = await createMockBot({ commands: [DetachedLate, DetachedOld, ActorWriteCommand] });
		const alice = bot.actor({ user: apiUser({ id: 'alice' }) });

		await alice.slash({ name: 'detached-late' });
		const beforeRelease = alice.restCalls(Routes.createMessage);
		expect(beforeRelease).toEqual([]);
		releaseLate();
		await bot.settle();
		const afterLate = alice.restCalls(Routes.createMessage);
		expect(afterLate.map(call => call.params.channelId)).toEqual(['late-alice']);
		expect(beforeRelease).toEqual([]);

		await alice.slash({ name: 'detached-old' });
		await alice.slash({ name: 'actor-write' });
		const beforeOld = alice.restCalls(Routes.createMessage);
		expect(beforeOld.map(call => call.params.channelId)).toEqual(['late-alice', 'actor-alice']);
		releaseOld();
		await bot.settle();
		expect(alice.restCalls(Routes.createMessage).map(call => call.params.channelId)).toEqual([
			'late-alice',
			'actor-alice',
			'old-alice',
		]);
		expect(beforeOld.map(call => call.params.channelId)).toEqual(['late-alice', 'actor-alice']);
	});

	test('exposes pending calls on re-read without mutating earlier snapshots', async () => {
		await using bot = await createMockBot();
		let release!: (value: { id: string; type: number }) => void;
		bot.rest.intercept(
			Routes.fetchChannel,
			() =>
				new Promise(resolve => {
					release = resolve;
				}),
		);

		const request = bot.rest.call(Routes.fetchChannel, { channelId: 'pending-channel' });
		const pending = bot.restCalls(Routes.fetchChannel);
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({ settled: false, response: undefined });

		release({ id: 'pending-channel', type: 0 });
		await request;
		const settled = bot.restCalls(Routes.fetchChannel);
		expect(settled[0]).toMatchObject({ settled: true, response: { id: 'pending-channel', type: 0 } });
		expect(pending[0]).toMatchObject({ settled: false, response: undefined });
		expect(settled).not.toBe(pending);
	});

	test('records no-content responses as undefined and complete with_response callback payloads', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'void-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'void-actor' }) });
		const target = world.registerMember(guild.id, { user: apiUser({ id: 'void-target' }) });
		const channel = world.registerChannel(guild.id, { id: 'void-channel' });
		const deleted = world.registerMessage(channel.id, { id: 'void-delete' });
		const pinned = world.registerMessage(channel.id, { id: 'void-pin' });
		world.registerEmoji(guild.id, { id: 'void-emoji', name: 'temporary' });
		const responses: unknown[] = [];

		@Declare({ name: 'void-mutations', description: 'Runs successful no-content REST mutations' })
		class VoidMutationsCommand extends Command {
			async run(ctx: CommandContext) {
				responses.push(await ctx.client.members.ban(guild.id, target.user.id));
				responses.push(await ctx.client.messages.delete(deleted.id, channel.id));
				responses.push(await ctx.client.channels.setPin(pinned.id, channel.id));
				responses.push(await ctx.client.emojis.delete(guild.id, 'void-emoji'));
			}
		}

		await using bot = await createMockBot({ commands: [VoidMutationsCommand, CallbackResponseCommand], world });
		await bot.slash({ name: 'void-mutations', guildId: guild.id, channel, user: actor.user });

		expect(responses).toEqual([undefined, undefined, undefined, undefined]);
		expect(bot.restCalls(Routes.ban)[0]).toMatchObject({ settled: true, response: undefined });
		expect(bot.restCalls(Routes.deleteMessage)[0]).toMatchObject({ settled: true, response: undefined });
		expect(bot.restCalls(Routes.pinMessage)[0]).toMatchObject({ settled: true, response: undefined });
		expect(bot.restCalls(Routes.deleteEmoji)[0]).toMatchObject({ settled: true, response: undefined });
		expect(bot.world.query.ban({ guildId: guild.id, userId: target.user.id })).toBeDefined();
		expect(bot.world.query.message({ channelId: channel.id, id: deleted.id })).toBeUndefined();
		expect(bot.world.query.pin({ channelId: channel.id, messageId: pinned.id })).toBeDefined();
		expect(bot.world.query.emoji({ guildId: guild.id, id: 'void-emoji' })).toBeUndefined();

		const callbackParams = { id: 'void-interaction', token: 'void-token' };
		const callbackResponse = await bot.rest.call(Routes.interactionCallback, callbackParams, {
			body: { type: 8, data: { choices: [] } },
			query: { with_response: false },
		});
		expect(callbackResponse).toBeUndefined();
		await expectDiscordError(
			bot.rest.call(Routes.interactionCallback, callbackParams, {
				body: { type: 8, data: { choices: [] } },
				query: { with_response: false },
			}),
			DiscordErrors.AlreadyAcknowledged,
		);

		await bot.slash({ name: 'callback-response', guildId: guild.id, channel, user: actor.user });
		const messageCallback = bot
			.restCalls(Routes.interactionCallback)
			.find(call => call.params.id !== 'void-interaction');
		expect(messageCallback?.response).toMatchObject({
			interaction: { id: messageCallback?.params.id, type: InteractionType.ApplicationCommand },
			resource: { type: InteractionResponseType.ChannelMessageWithSource, message: { content: 'callback response' } },
		});

		await bot.rest.call(
			Routes.interactionCallback,
			{ id: 'autocomplete-interaction', token: 'autocomplete-token' },
			{
				body: { type: InteractionResponseType.ApplicationCommandAutocompleteResult, data: { choices: [] } },
				query: { with_response: true },
			},
		);
		expect(
			bot.restCalls(Routes.interactionCallback).find(call => call.params.id === 'autocomplete-interaction')?.response,
		).toEqual({
			interaction: { id: 'autocomplete-interaction', type: InteractionType.ApplicationCommandAutocomplete },
		});
	});
});
