import { Command, type CommandContext, ComponentCommand, type ComponentContext, Declare, Modal } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { chatInputInteraction } from '../../src/bot/interactions';
import { apiUser } from '../../src/bot/payloads';
import { Routes } from '../../src/bot/routes';
import { mockWorld } from '../../src/bot/world';

describe('concurrent dispatch isolation', () => {
	test('creating, resetting, and closing another bot cannot reuse a live bot interaction id or token', async () => {
		@Declare({ name: 'id-probe', description: 'dispatch id probe' })
		class IdProbe extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'ok' });
			}
		}

		await using firstBot = await createMockBot({ commands: [IdProbe] });
		const first = await firstBot.slash({ name: 'id-probe' });
		const firstCallback = first.actions.find(action => action.route.endsWith('/callback'));

		const secondBot = await createMockBot({ commands: [IdProbe] });
		await secondBot.reset();
		await secondBot.close();

		const second = await firstBot.slash({ name: 'id-probe' });
		const secondCallback = second.actions.find(action => action.route.endsWith('/callback'));
		const parts = [firstCallback, secondCallback].map(action => {
			const match = /^\/interactions\/([^/]+)\/([^/]+)\/callback$/.exec(action?.route ?? '');
			if (!match) throw new Error(`expected interaction callback route, got ${action?.route}`);
			return { id: match[1], token: match[2] };
		});
		expect(new Set(parts.map(p => p.id)).size).toBe(2);
		expect(new Set(parts.map(p => p.token)).size).toBe(2);
		expect(second.content).toBe('ok');
	});

	test('concurrent slash/button races and parallel commands keep disjoint actions and own replies', async () => {
		const claimed = new Set<string>();
		const verdict = (key: string): 'won' | 'already' => {
			if (claimed.has(key)) return 'already';
			claimed.add(key);
			return 'won';
		};

		@Declare({ name: 'claim', description: 'Claim the resource' })
		class ClaimCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: `slash:${verdict('resource')}` });
			}
		}

		@Declare({ name: 'alpha', description: 'a' })
		class Alpha extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'reply:alpha' });
			}
		}
		@Declare({ name: 'bravo', description: 'b' })
		class Bravo extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'reply:bravo' });
			}
		}
		@Declare({ name: 'charlie', description: 'c' })
		class Charlie extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'reply:charlie' });
			}
		}

		class ClaimButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'claim:123';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: `button:${verdict('resource')}` });
			}
		}

		await using bot = await createMockBot({
			commands: [ClaimCommand, Alpha, Bravo, Charlie],
			components: [ClaimButton],
		});
		await bot.rest.request('POST', '/channels/claim-channel/messages', {
			body: {
				content: 'claim source',
				components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'claim:123', label: 'Claim' }] }],
			},
		});
		const source = bot.rest.actions.at(-1)!;
		const raw = bot.actor({ session: false });

		const [slashRes, btnRes, ...parallel] = await Promise.all([
			raw.slash({ name: 'claim' }),
			raw.clickButton('claim:123', { source }),
			raw.slash({ name: 'alpha' }),
			raw.slash({ name: 'bravo' }),
			raw.slash({ name: 'charlie' }),
		]);

		expect(slashRes.messages.map(m => m.content)).toEqual([expect.stringMatching(/^slash:/)]);
		expect(btnRes.messages.map(m => m.content)).toEqual([expect.stringMatching(/^button:/)]);
		expect([slashRes.content?.split(':')[1], btnRes.content?.split(':')[1]].sort()).toEqual(['already', 'won']);
		expect(parallel.map(r => r.content)).toEqual(['reply:alpha', 'reply:bravo', 'reply:charlie']);

		const flatSeqs = [slashRes, btnRes, ...parallel].flatMap(r => r.actions.map(a => a.seq));
		expect(new Set(flatSeqs).size).toBe(flatSeqs.length);
	});

	test('until() gates and webhook attribution ignore concurrent dispatches, token substrings, and foreign app ids', async () => {
		let releaseA!: () => void;
		const aMayBan = new Promise<void>(resolve => {
			releaseA = resolve;
		});

		@Declare({ name: 'ban-a', description: 'Bans 111 after barrier' })
		class BanA extends Command {
			async run(ctx: CommandContext) {
				await aMayBan;
				await ctx.client.members.ban('guild-a', '111');
				await ctx.write({ content: 'a-done' });
			}
		}

		@Declare({ name: 'ban-b', description: 'Bans 222 immediately' })
		class BanB extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.members.ban('guild-b', '222');
				await ctx.write({ content: 'b-done' });
			}
		}

		@Declare({ name: 'token-probe', description: 'Replies while out-of-band webhooks run' })
		class TokenProbe extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'reply:probe' });
			}
		}

		await using bot = await createMockBot({ commands: [BanA, BanB, TokenProbe], onUnhandledRest: 'silent' });
		const dispatchA = bot.actor({ session: false }).slash({ name: 'ban-a' });
		const aGate = dispatchA.until(Routes.ban);

		expect((await bot.slash({ name: 'ban-b' })).content).toBe('b-done');
		expect(bot.restCalls(Routes.ban)[0]?.dispatchId).not.toBe(dispatchA.dispatchId);

		releaseA();
		const hit = await aGate;
		expect(hit.dispatchId).toBe(dispatchA.dispatchId);
		expect(hit.route).toBe('/guilds/guild-a/bans/111');
		expect((await dispatchA).content).toBe('a-done');

		// Token substring near-miss
		const subPayload = chatInputInteraction({ name: 'token-probe' });
		subPayload.token = 'slipher-mock-interaction-token-attribution-probe';
		await bot.rest.request('PATCH', `/webhooks/app/${subPayload.token}X/messages/@original`).catch(() => {});
		const subResult = await bot.dispatchInteraction(subPayload);
		expect(subResult.actions.some(a => a.route.includes(`${subPayload.token}X`))).toBe(false);
		expect(subResult.edits).toHaveLength(0);

		// Same token on a standalone webhook (different app id)
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'token-app-guild' });
		const channel = world.registerChannel(guild.id, { id: 'token-app-channel' });
		const webhook = world.registerWebhook(channel.id, { id: 'standalone-webhook', token: 'shared-token' });
		await using worldBot = await createMockBot({ commands: [TokenProbe], world });
		await worldBot.rest.request('POST', `/webhooks/${webhook.id}/shared-token`, { body: { content: 'out-of-band' } });
		const appPayload = chatInputInteraction({ name: 'token-probe', channel, guildId: guild.id });
		appPayload.token = 'shared-token';
		const appResult = await worldBot.dispatchInteraction(appPayload);
		expect(appResult.actions.some(a => a.route === `/webhooks/${webhook.id}/shared-token`)).toBe(false);
		expect(appResult.followups).toHaveLength(0);
	});

	test('held sources, message-less RecordedAction sources, and independent raw synthetic dispatches', async () => {
		let release!: () => void;
		const hold = new Promise<void>(resolve => {
			release = resolve;
		});

		@Declare({ name: 'hold-source', description: 'Sends a component and parks' })
		class HoldSource extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({
					content: 'source',
					components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'claim:123', label: 'Claim' }] }],
				});
				await hold;
			}
		}

		class FreshButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'claim:fresh';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'clicked' });
			}
		}

		await using bot = await createMockBot({ commands: [HoldSource], components: [FreshButton] });
		const raw = bot.actor({ session: false });
		const active = raw.slash({ name: 'hold-source' });
		await active.until(Routes.interactionCallback);

		expect(() => raw.clickButton('claim:123')).toThrow(/no source message resolved/);
		expect(await raw.clickButton('claim:fresh', { allowSyntheticSource: true })).toMatchObject({ content: 'clicked' });

		release();
		await active;

		await bot.rest.request('POST', '/interactions/no-message/no-message-token/callback', { body: { type: 6 } });
		await expect(bot.clickButton('claim:fresh', { source: bot.rest.actions.at(-1)! })).rejects.toThrow(
			/has no message id/,
		);
	});

	test('concurrent waitFor modals for the same user fail loud, and failed untilModal waits dispose cleanly', async () => {
		@Declare({ name: 'no-modal', description: 'Completes without opening a modal' })
		class NoModal extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'no modal' });
			}
		}

		class ModalButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId.startsWith('modal:');
			}
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.interaction.modal(new Modal().setCustomId(ctx.customId).setTitle(ctx.customId).setComponents([]), {
					waitFor: 30_000,
				});
			}
		}

		await using bot = await createMockBot({ commands: [NoModal], components: [ModalButton] });
		const user = apiUser({ id: 'same-modal-user' });
		const raw = bot.actor({ session: false });

		const failed = raw.slash({ name: 'no-modal', user });
		await expect(failed.untilModal()).rejects.toThrow(/completed without opening a modal/);

		await bot.rest.request('POST', '/channels/same-modal-channel/messages', {
			body: {
				content: 'modal source',
				components: [
					{
						type: 1,
						components: [
							{ type: 2, style: 1, custom_id: 'modal:first', label: 'First' },
							{ type: 2, style: 1, custom_id: 'modal:second', label: 'Second' },
						],
					},
				],
			},
		});
		const source = bot.rest.actions.at(-1)!;

		const first = raw.clickButton('modal:first', { user, source });
		await expect(first.untilModal()).resolves.toBeUndefined();

		const second = raw.clickButton('modal:second', { user, source });
		await expect(second.untilModal()).rejects.toThrow(/already has a pending modal owned by dispatch/);
		await first.timeoutModal();
	});
});
