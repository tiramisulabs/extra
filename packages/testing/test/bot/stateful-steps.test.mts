import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	ContextMenuCommand,
	Declare,
	EntryPointCommand,
	Label,
	type MenuCommandContext,
	Modal,
	ModalCommand,
	type ModalContext,
	StringSelectMenu,
	type StringSelectMenuInteraction,
	StringSelectOption,
	TextInput,
	type UserCommandInteraction,
} from 'seyfert';
import { ApplicationCommandType, ButtonStyle, EntryPointCommandHandlerType, TextInputStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot, Routes, rendered } from '../../src';
import { apiChannel, apiUser } from '../../src/bot/payloads';

describe('stateful interaction steps', () => {
	test('drives slash -> modal -> summary button -> completion and prevents replaying a consumed waitFor modal', async () => {
		const events: string[] = [];
		let fallbackRuns = 0;

		@Declare({ name: 'profile', description: 'Edit a profile' })
		class ProfileCommand extends Command {
			async run(ctx: CommandContext) {
				const submit = await ctx.interaction.modal(
					new Modal()
						.setCustomId('profile-modal')
						.setTitle('Profile')
						.setComponents([
							new Label()
								.setLabel('Display name')
								.setComponent(new TextInput({ custom_id: 'display-name', style: TextInputStyle.Short })),
						]),
					{ waitFor: 30_000 },
				);
				if (!submit) return;

				events.push(`name:${submit.getInputValue('display-name')}`);
				events.push(`modal-context:${submit.guildId}:${submit.channel.id}`);
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('save-profile').setLabel('Save').setStyle(ButtonStyle.Primary),
				]);
				const summary = await submit.editOrReply({ content: 'Review profile', components: [row] }, true);
				const confirmation = await summary.createComponentCollector().waitFor('save-profile');
				if (!confirmation) return;

				events.push(`click-context:${confirmation.guildId}:${confirmation.channel.id}`);
				events.push('saved');
				await confirmation.write({ content: 'Profile saved', components: [] });
			}
		}

		class ProfileModalFallback extends ModalCommand {
			customId = 'profile-modal';
			async run(ctx: ModalContext) {
				fallbackRuns++;
				await ctx.write({ content: 'synthetic fallback' });
			}
		}

		await using bot = await createMockBot({ commands: [ProfileCommand], components: [ProfileModalFallback] });
		const guildId = 'profile-guild';
		const channel = apiChannel({ id: 'profile-channel', guildId });

		await bot.slash({ name: 'profile', guildId, channel });
		rendered(bot).get.modal('profile-modal');

		await bot.submitModal('profile-modal', { 'display-name': 'Ada' });
		expect(rendered(bot).query.modal('profile-modal')).toBeUndefined();
		rendered(bot).get.button('save-profile');
		expect(events).toEqual(['name:Ada', `modal-context:${guildId}:${channel.id}`]);

		await bot.clickButton('save-profile');
		expect(rendered(bot).query.button('save-profile')).toBeUndefined();
		rendered(bot).get.message({ content: 'Profile saved' });
		expect(events).toEqual([
			'name:Ada',
			`modal-context:${guildId}:${channel.id}`,
			`click-context:${guildId}:${channel.id}`,
			'saved',
		]);
		expect(fallbackRuns).toBe(0);
		await expect(bot.clickButton('save-profile')).rejects.toThrow(/does not contain a component/);

		const raw = bot.actor({ session: false });
		expect(() => raw.submitModal('profile-modal', { 'display-name': 'second' })).toThrow(/not rendered/);
		await expect(
			raw.submitModal('profile-modal', { 'display-name': 'synthetic' }, { allowSyntheticSource: true }),
		).resolves.toMatchObject({ content: 'synthetic fallback' });
		expect(fallbackRuns).toBe(1);
	});

	test('checkpoint boundaries: non-input work waits, impossible waitFor fails fast, stopped collectors skip, regex /gy works', async () => {
		let release!: () => void;
		const paused = new Promise<void>(resolve => {
			release = resolve;
		});
		let markRendered!: () => void;
		const renderedEarly = new Promise<void>(resolve => {
			markRendered = resolve;
		});
		let resolved = false;

		@Declare({ name: 'slow-panel', description: 'Render before finishing non-input work' })
		class SlowPanel extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('eventual').setLabel('Eventual').setStyle(ButtonStyle.Primary),
				]);
				await ctx.write({ content: 'rendered early', components: [row] });
				markRendered();
				await paused;
			}
		}

		@Declare({ name: 'broken-checkpoint', description: 'Registers an impossible checkpoint' })
		class BrokenCheckpoint extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('visible').setLabel('Visible').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: 'Broken', components: [row] }, true);
				await message.createComponentCollector().waitFor('missing', 1);
			}
		}

		@Declare({ name: 'stopped-wait', description: 'Waits after its collector stopped' })
		class StoppedWait extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('stopped').setLabel('Stopped').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: 'initial', components: [row] }, true);
				const collector = message.createComponentCollector();
				collector.stop();
				await collector.waitFor('stopped');
				await ctx.interaction.followup({ content: 'after stopped wait', components: [] });
			}
		}

		@Declare({ name: 'regex-wait', description: 'Waits with a stateful regular expression' })
		class RegexWait extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('regex-go').setLabel('Go').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: 'regex panel', components: [row] }, true);
				const click = await message.createComponentCollector().waitFor(/^regex-go$/gy);
				if (click) await click.write({ content: 'regex complete', components: [] });
			}
		}

		await using bot = await createMockBot({
			commands: [SlowPanel, BrokenCheckpoint, StoppedWait, RegexWait],
		});

		const action = bot.slash({ name: 'slow-panel' }).then(() => {
			resolved = true;
		});
		await renderedEarly;
		expect(resolved).toBe(false);
		release();
		await action;
		expect(resolved).toBe(true);
		rendered(bot).get.button('eventual');

		await expect(bot.slash({ name: 'broken-checkpoint' })).rejects.toThrow(
			/waiting for missing, but the rendered components are \[visible\]/,
		);
		await bot.reset();

		await bot.slash({ name: 'stopped-wait' });
		rendered(bot).get.message({ content: 'after stopped wait' });

		await bot.slash({ name: 'regex-wait' });
		await bot.clickButton('regex-go');
		rendered(bot).get.message({ content: 'regex complete' });
	});

	test('busy sessions reject concurrent and synthetic steps, and opener errors propagate through resuming clicks', async () => {
		let release!: () => void;
		const held = new Promise<void>(resolve => {
			release = resolve;
		});
		let markBusy!: () => void;
		const busyWritten = new Promise<void>(resolve => {
			markBusy = resolve;
		});

		@Declare({ name: 'held-flow', description: 'Stays busy without asking for input' })
		class HeldFlow extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'busy' });
				markBusy();
				await held;
			}
		}

		@Declare({ name: 'other-flow', description: 'Must not join the held flow' })
		class OtherFlow extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'other' });
			}
		}

		@Declare({ name: 'explode-after-click', description: 'Fails after confirmation' })
		class ExplodeAfterClick extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('explode').setLabel('Explode').setStyle(ButtonStyle.Danger),
				]);
				const message = await ctx.write({ content: 'Confirm', components: [row] }, true);
				await message.createComponentCollector().waitFor('explode');
				throw new Error('creation failed');
			}
		}

		class PanelButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'serialize-panel';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'panel clicked' });
			}
		}

		await using bot = await createMockBot({
			commands: [HeldFlow, OtherFlow, ExplodeAfterClick],
			components: [PanelButton],
		});
		const panelist = bot.actor({ user: apiUser({ id: 'serialize-user' }), allowSyntheticSource: true });
		const first = panelist.slash({ name: 'held-flow' });
		await busyWritten;

		await expect(panelist.slash({ name: 'other-flow' })).rejects.toThrow(/already has a pending flow/);
		await expect(panelist.clickButton('serialize-panel')).rejects.toThrow(TypeError);
		release();
		await first;
		await expect(panelist.clickButton('serialize-panel')).resolves.toMatchObject({ content: 'panel clicked' });

		await bot.slash({ name: 'explode-after-click' });
		await expect(bot.clickButton('explode')).rejects.toThrow('creation failed');
	});

	test('actor state isolates users and locations while explicit sources let another actor drive the owning flow', async () => {
		@Declare({ name: 'public-panel', description: 'A panel isolated per actor/location' })
		class PublicPanel extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('public-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: `panel:${ctx.author.id}:${ctx.guildId}`, components: [row] }, true);
				const click = await message.createComponentCollector().waitFor('public-continue');
				if (click) {
					await click.write({
						content: `done:${click.user.id}:${click.guildId}:${click.channel.id}`,
						components: [],
					});
				}
			}
		}

		await using bot = await createMockBot({ commands: [PublicPanel] });
		const alice = bot.actor({
			user: apiUser({ id: 'alice' }),
			guildId: 'alice-guild',
			channel: apiChannel({ id: 'alice-channel', guildId: 'alice-guild' }),
		});
		const aliceOther = bot.actor({
			user: apiUser({ id: 'alice' }),
			guildId: 'alice-guild-2',
			channel: apiChannel({ id: 'alice-channel-2', guildId: 'alice-guild-2' }),
		});
		const bob = bot.actor({
			user: apiUser({ id: 'bob' }),
			guildId: 'bob-guild',
			channel: apiChannel({ id: 'bob-channel', guildId: 'bob-guild' }),
		});

		await Promise.all([
			alice.slash({ name: 'public-panel' }),
			aliceOther.slash({ name: 'public-panel' }),
			bob.slash({ name: 'public-panel' }),
		]);
		rendered(alice).get.message({ content: 'panel:alice:alice-guild' });
		rendered(aliceOther).get.message({ content: 'panel:alice:alice-guild-2' });
		rendered(bob).get.message({ content: 'panel:bob:bob-guild' });

		const aliceReply = alice
			.restCalls()
			.find(
				action =>
					(action.body as { data?: { content?: string } } | undefined)?.data?.content === 'panel:alice:alice-guild',
			);
		const aliceMessageId = (aliceReply?.response as { resource?: { message?: { id?: string } } } | undefined)?.resource
			?.message?.id;
		expect(aliceMessageId).toBeTruthy();

		await bob.clickButton('public-continue', { source: aliceMessageId });
		rendered(bot).get.message({ content: 'done:bob:alice-guild:alice-channel' });
		rendered(alice).get.message({ content: 'done:bob:alice-guild:alice-channel' });
		rendered(bob).get.message({ content: 'panel:bob:bob-guild' });
		const callbackContents = (calls: readonly { body?: unknown }[]) =>
			calls.map(call => (call.body as { data?: { content?: string } } | undefined)?.data?.content);
		expect(callbackContents(alice.restCalls(Routes.interactionCallback))).toContain(
			'done:bob:alice-guild:alice-channel',
		);
		expect(callbackContents(bob.restCalls(Routes.interactionCallback))).not.toContain(
			'done:bob:alice-guild:alice-channel',
		);

		await aliceOther.clickButton('public-continue');
		rendered(aliceOther).get.message({ content: 'done:alice:alice-guild-2:alice-channel-2' });
		await bob.clickButton('public-continue');
		rendered(bob).get.message({ content: 'done:bob:bob-guild:bob-channel' });
	});

	test('entry points, context menus, and standalone modals compose with ComponentCommand and ModalCommand', async () => {
		class EntryContinue extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'entry-continue';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'entry complete' });
			}
		}

		class PreferencesEntry extends EntryPointCommand {
			name = 'preferences';
			description = 'Open preferences';
			handler = EntryPointCommandHandlerType.AppHandler;

			async run(ctx: Parameters<NonNullable<EntryPointCommand['run']>>[0]) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('entry-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
				]);
				await ctx.write({ content: 'Entry panel', components: [row] });
			}
		}

		class EditPreferences extends ContextMenuCommand {
			type = ApplicationCommandType.User as const;
			name = 'Edit Preferences';

			async run(ctx: MenuCommandContext<UserCommandInteraction>) {
				const submit = await ctx.interaction.modal(
					new Modal()
						.setCustomId('preferences-modal')
						.setTitle('Preferences')
						.setComponents([
							new Label()
								.setLabel('Theme')
								.setComponent(new TextInput({ custom_id: 'theme', style: TextInputStyle.Short })),
						]),
					{ waitFor: 30_000 },
				);
				if (submit) await submit.write({ content: `theme:${submit.getInputValue('theme')}` });
			}
		}

		@Declare({ name: 'open-preferences', description: 'Open standalone modal' })
		class OpenPreferences extends Command {
			async run(ctx: CommandContext) {
				await ctx.interaction.modal(
					new Modal()
						.setCustomId('standalone-preferences')
						.setTitle('Preferences')
						.setComponents([
							new Label()
								.setLabel('Locale')
								.setComponent(new TextInput({ custom_id: 'locale', style: TextInputStyle.Short })),
						]),
				);
			}
		}

		class PreferencesModal extends ModalCommand {
			customId = 'standalone-preferences';
			async run(ctx: ModalContext) {
				await ctx.write({ content: `locale:${ctx.interaction.getInputValue('locale')}` });
			}
		}

		await using bot = await createMockBot({
			commands: [PreferencesEntry, EditPreferences, OpenPreferences],
			components: [EntryContinue, PreferencesModal],
		});

		await bot.entryPoint({ name: 'preferences' });
		rendered(bot).get.button('entry-continue');
		await bot.clickButton('entry-continue');
		rendered(bot).get.message({ content: 'entry complete' });

		const actor = bot.actor({ user: apiUser({ id: 'preferences-editor' }) });
		await actor.userMenu({ name: 'Edit Preferences', target: apiUser({ id: 'preferences-target' }) });
		rendered(actor).get.modal('preferences-modal');
		await actor.submitModal('preferences-modal', { theme: 'dark' });
		rendered(actor).get.message({ content: 'theme:dark' });

		await bot.slash({ name: 'open-preferences' });
		rendered(bot).get.modal('standalone-preferences');
		await bot.submitModal('standalone-preferences', { locale: 'es' });
		rendered(bot).get.message({ content: 'locale:es' });
	});

	test('validation rejections preserve checkpoints for valid select, button, and modal follow-ups', async () => {
		@Declare({ name: 'choose-theme', description: 'Choose a theme' })
		class ChooseTheme extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<StringSelectMenu>().setComponents([
					new StringSelectMenu()
						.setCustomId('theme-select')
						.setOptions([
							new StringSelectOption().setLabel('Dark').setValue('dark'),
							new StringSelectOption().setLabel('Light').setValue('light'),
						]),
				]);
				const message = await ctx.write({ content: 'Choose', components: [row] }, true);
				const select = await message.createComponentCollector().waitFor<StringSelectMenuInteraction>('theme-select');
				if (select) await select.write({ content: `selected:${select.values[0]}`, components: [] });
			}
		}

		@Declare({ name: 'choose-action', description: 'Choose an action' })
		class ChooseAction extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button()
						.setCustomId('disabled-action')
						.setLabel('Disabled')
						.setStyle(ButtonStyle.Secondary)
						.setDisabled(true),
					new Button().setCustomId('enabled-action').setLabel('Enabled').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: 'Choose', components: [row] }, true);
				const click = await message.createComponentCollector().waitFor(['disabled-action', 'enabled-action']);
				if (click) await click.write({ content: `clicked:${click.customId}`, components: [] });
			}
		}

		@Declare({ name: 'edit-locale', description: 'Edit locale' })
		class EditLocale extends Command {
			async run(ctx: CommandContext) {
				const submit = await ctx.interaction.modal(
					new Modal()
						.setCustomId('locale-modal')
						.setTitle('Locale')
						.setComponents([
							new Label()
								.setLabel('Locale')
								.setComponent(new TextInput({ custom_id: 'locale', style: TextInputStyle.Short })),
						]),
					{ waitFor: 30_000 },
				);
				if (submit) await submit.write({ content: `locale:${submit.getInputValue('locale')}` });
			}
		}

		await using bot = await createMockBot({ commands: [ChooseTheme, ChooseAction, EditLocale] });

		await bot.slash({ name: 'choose-theme' });
		await expect(bot.selectMenu('theme-select', ['unknown'])).rejects.toThrow(/is not an option/);
		rendered(bot).get.select('theme-select');
		await bot.selectMenu('theme-select', ['dark']);
		rendered(bot).get.message({ content: 'selected:dark' });

		await bot.slash({ name: 'choose-action' });
		await expect(bot.clickButton('disabled-action')).rejects.toThrow(/disabled/);
		rendered(bot).get.button('enabled-action');
		await bot.clickButton('enabled-action');
		rendered(bot).get.message({ content: 'clicked:enabled-action' });

		await bot.slash({ name: 'edit-locale' });
		await expect(bot.submitModal('locale-modal', { ghost: 'x' })).rejects.toThrow(/not inputs/);
		rendered(bot).get.modal('locale-modal');
		await bot.submitModal('locale-modal', { locale: 'es' });
		rendered(bot).get.message({ content: 'locale:es' });
	});

	test('unrendered handlers require explicit allowSyntheticSource on both sessioned and raw actors', async () => {
		class SyntheticButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'synthetic-button';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'raw button' });
			}
		}

		class SyntheticModal extends ModalCommand {
			customId = 'synthetic-modal';
			async run(ctx: ModalContext) {
				await ctx.write({ content: 'raw modal' });
			}
		}

		class SyntheticSelect extends ComponentCommand {
			componentType = 'StringSelect' as const;
			customId = 'synthetic-select';
			async run(ctx: ComponentContext<'StringSelect'>) {
				await ctx.write({ content: `raw select:${ctx.interaction.values[0]}` });
			}
		}

		await using bot = await createMockBot({ components: [SyntheticButton, SyntheticModal, SyntheticSelect] });
		await expect(bot.clickButton('synthetic-button')).rejects.toThrow(/not available in the current state/);
		await expect(bot.submitModal('synthetic-modal')).rejects.toThrow(/not available in the current state/);

		const raw = bot.actor({ session: false });
		expect(() => raw.clickButton('synthetic-button')).toThrow(/allowSyntheticSource: true/);
		expect(() => raw.selectMenu('synthetic-select', ['dark'])).toThrow(/allowSyntheticSource: true/);
		expect(() => raw.submitModal('synthetic-modal')).toThrow(/allowSyntheticSource: true/);

		await expect(raw.clickButton('synthetic-button', { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'raw button',
		});
		await expect(raw.selectMenu('synthetic-select', ['dark'], { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'raw select:dark',
		});
		await expect(raw.submitModal('synthetic-modal', {}, { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'raw modal',
		});
	});
});
