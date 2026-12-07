import { join } from 'node:path';
import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	createEvent,
	createStringOption,
	Declare,
	Group,
	Groups,
	Label,
	MessageFlags,
	Modal,
	Options,
	SubCommand,
	TextInput,
} from 'seyfert';
import { ButtonStyle, TextInputStyle } from 'seyfert/lib/types';
import { expect, test, vi } from 'vitest';
import { createMockBot, type MockBotEvent, rendered } from '../../src';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError } from './_setup';

test('conversation filters channel access and ephemeral ownership across replies, followups, and collector continuations', async () => {
	const world = mockWorld();
	const guild = world.registerGuild({ id: 'lab-visibility', everyonePermissions: ['ViewChannel', 'SendMessages'] });
	const access = world.registerRole(guild.id, { id: 'lab-access', permissions: ['ViewChannel'] });
	const channel = world.registerChannel(guild.id, {
		id: 'lab-private',
		overwrites: [
			{ id: guild.id, type: 'role', deny: ['ViewChannel'] },
			{ id: access.id, type: 'role', allow: ['ViewChannel'] },
		],
	});
	const owner = world.registerMember(guild.id, { user: apiUser({ id: 'lab-owner' }), roles: [access.id] });
	const viewer = world.registerMember(guild.id, { user: apiUser({ id: 'lab-viewer' }), roles: [access.id] });
	const excluded = world.registerMember(guild.id, { user: apiUser({ id: 'lab-excluded' }) });

	@Declare({ name: 'lab-post', description: 'Post a thread' })
	class Post extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'original' });
			await ctx.editResponse({ content: 'edited' });
			await ctx.followup({ content: 'private followup', flags: MessageFlags.Ephemeral });
		}
	}

	@Declare({ name: 'private-collect', description: 'Private collector' })
	class PrivateCollect extends Command {
		async run(ctx: CommandContext) {
			const message = await ctx.write(
				{
					content: 'Continue',
					components: [
						new ActionRow<Button>().setComponents(
							new Button().setCustomId('private-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
						),
					],
				},
				true,
			);
			const click = await message.createComponentCollector().waitFor('private-continue');
			if (!click) return;
			await click.write({ content: 'private reply', flags: MessageFlags.Ephemeral });
			await click.followup({ content: 'private collector followup', flags: MessageFlags.Ephemeral });
		}
	}

	await using bot = await createMockBot({ commands: [Post, PrivateCollect], world });
	const actorSession = bot.actor({ user: owner.user, guildId: guild.id, channel });
	const posted = await actorSession.slash({ name: 'lab-post' });
	const owned = bot.conversation({ userId: owner.user.id, channelId: channel.id });
	const other = bot.conversation({ userId: viewer.user.id, channelId: channel.id });
	expect(owned.messages.map(message => message.payload.content)).toEqual(['edited', 'private followup']);
	expect(owned.messages[0].editedAt).toBeDefined();
	expect(owned.messages[0].ownerId).toBe(owner.user.id);
	expect(owned.messages[0].interactionId).toBeDefined();
	expect(other.messages.map(message => message.payload.content)).toEqual(['edited']);
	expect(bot.conversation({ userId: excluded.user.id, channelId: channel.id })).toMatchObject({
		messages: [],
		diagnostics: ['no-view-channel'],
	});

	const originalId = owned.messages[0].id;
	const followupId = owned.messages[1].id;
	const editRoute = posted.actions.find(action => action.route.includes('/messages/@original'))?.route;
	if (!editRoute) throw new Error('expected @original edit route');
	await bot.rest.request('PATCH', editRoute.replace('@original', followupId) as `/${string}`, {
		body: { content: 'private updated' },
	});
	expect(
		bot.conversation({ userId: owner.user.id, channelId: channel.id }).messages.find(m => m.id === followupId),
	).toMatchObject({ visibility: 'ephemeral', ownerId: owner.user.id, payload: { content: 'private updated' } });

	await bot.rest.request('DELETE', editRoute as `/${string}`);
	expect(bot.conversation({ userId: owner.user.id, channelId: channel.id }).messages.map(m => m.id)).not.toContain(
		originalId,
	);
	expect(bot.inspectChannel(channel.id).messages.find(m => m.id === originalId)).toMatchObject({
		deleted: true,
		payload: { content: 'edited' },
	});

	await actorSession.slash({ name: 'private-collect' });
	const source = bot.conversation({ userId: owner.user.id, channelId: channel.id }).messages.at(-1);
	await actorSession.clickButton('private-continue', { source: source?.id });
	const afterCollect = bot.conversation({ userId: owner.user.id, channelId: channel.id });
	const privateMessages = afterCollect.messages.filter(m => m.visibility === 'ephemeral');
	expect(privateMessages.map(m => m.payload.content)).toEqual([
		'private updated',
		'private reply',
		'private collector followup',
	]);
	expect(privateMessages.every(m => m.ownerId === owner.user.id && m.interactionId)).toBe(true);
	expect(
		bot.conversation({ userId: viewer.user.id, channelId: channel.id }).messages.map(m => m.payload.content),
	).toEqual(['Continue']);
	rendered(actorSession).get.message({ content: 'private reply' });
	expect(rendered(actorSession).query.message({ content: 'edited' })).toBeUndefined();
});

test('seeded ephemeral views enforce channel access while component actions only enforce known ownership', async () => {
	const world = mockWorld();
	const guild = world.registerGuild({ id: 'seeded-private-guild', everyonePermissions: ['ViewChannel'] });
	const channel = world.registerChannel(guild.id);
	const owner = world.registerMember(guild.id, { user: apiUser({ id: 'seeded-owner' }) });
	const other = world.registerMember(guild.id, { user: apiUser({ id: 'seeded-other' }) });
	const excluded = world.registerMember(guild.id, { user: apiUser({ id: 'seeded-excluded' }) });
	const restricted = world.registerChannel(guild.id, {
		id: 'seeded-restricted-channel',
		overwrites: [{ id: guild.id, type: 'role', deny: ['ViewChannel'] }],
	});
	const missing = world.registerChannel(guild.id, { id: 'seeded-unregistered-channel' });
	const components = [
		{ type: 1, components: [{ type: 2, style: 1, custom_id: 'seeded-click', label: 'Open' }] },
		{
			type: 1,
			components: [{ type: 3, custom_id: 'seeded-select', options: [{ label: 'One', value: 'one' }] }],
		},
	];
	world.registerMessage(channel.id, {
		id: 'owned-private-panel',
		ownerId: owner.user.id,
		flags: MessageFlags.Ephemeral,
		components,
	});
	world.registerMessage(channel.id, { id: 'leaderboard-message', flags: MessageFlags.Ephemeral, components });
	world.registerMessage(channel.id, { id: 'second-unknown-owner', flags: MessageFlags.Ephemeral });
	world.registerMessage(restricted.id, { id: 'restricted-private-panel', flags: MessageFlags.Ephemeral, components });
	world.registerMessage(missing.id, { id: 'unregistered-private-panel', flags: MessageFlags.Ephemeral, components });
	world.build().channels.splice(world.build().channels.indexOf(missing), 1);

	class SeededButton extends ComponentCommand {
		componentType = 'Button' as const;
		customId = 'seeded-click';
		async run(ctx: ComponentContext<'Button'>) {
			await ctx.write({ content: 'opened' });
		}
	}
	class SeededSelect extends ComponentCommand {
		componentType = 'StringSelect' as const;
		customId = 'seeded-select';
		async run(ctx: ComponentContext<'StringSelect'>) {
			await ctx.write({ content: 'selected' });
		}
	}

	await using bot = await createMockBot({ components: [SeededButton, SeededSelect], world });
	const ownerActor = bot.actor({ member: owner, guildId: guild.id, channel });
	const otherActor = bot.actor({ member: other, guildId: guild.id, channel });
	const excludedActor = bot.actor({ member: excluded, guildId: guild.id, channel: restricted });

	const ownerView = bot.conversation({ userId: owner.user.id, channelId: channel.id });
	const otherView = bot.conversation({ userId: other.user.id, channelId: channel.id });
	expect(ownerView.messages.map(m => m.id)).toEqual(['owned-private-panel']);
	expect(otherView.messages.map(m => m.id)).toEqual([]);
	expect(ownerView.diagnostics).toContain('ephemeral-owner-unknown:2');
	expect(bot.inspectChannel(channel.id).diagnostics).toContain('ephemeral-owner-unknown');
	expect(bot.conversation({ userId: excluded.user.id, channelId: restricted.id })).toMatchObject({
		messages: [],
		diagnostics: ['no-view-channel'],
	});
	expect(bot.conversation({ userId: owner.user.id, channelId: missing.id })).toMatchObject({
		messages: [],
		diagnostics: ['unknown-channel'],
	});

	expect(await excludedActor.clickButton('seeded-click', { source: 'restricted-private-panel' })).toMatchObject({
		content: 'opened',
	});
	expect(
		await excludedActor.selectMenu('seeded-select', ['one'], { source: 'restricted-private-panel' }),
	).toMatchObject({ content: 'selected' });
	expect(await ownerActor.clickButton('seeded-click', { source: 'unregistered-private-panel' })).toMatchObject({
		content: 'opened',
	});
	expect(await ownerActor.clickButton('seeded-click', { source: 'owned-private-panel' })).toMatchObject({
		content: 'opened',
	});
	await expect(otherActor.clickButton('seeded-click', { source: 'owned-private-panel' })).rejects.toThrow(
		/ephemeral source message "owned-private-panel" is visible only to its owner/,
	);
	await expect(otherActor.selectMenu('seeded-select', ['one'], { source: 'owned-private-panel' })).rejects.toThrow(
		/ephemeral source message "owned-private-panel" is visible only to its owner/,
	);
	expect(await otherActor.clickButton('seeded-click', { source: 'leaderboard-message' })).toMatchObject({
		content: 'opened',
	});
});

test('admin role changes reject foreign roles, sync world/cache/events, and affect bot REST permissions', async () => {
	const world = mockWorld();
	const guild = world.registerGuild({ id: 'lab-roles', ownerId: 'lab-owner' });
	const manage = world.registerRole(guild.id, { id: 'lab-manage', permissions: ['ManageRoles'], position: 10 });
	const assigned = world.registerRole(guild.id, { id: 'lab-assigned', position: 1 });
	const foreign = world.registerRole(world.registerGuild({ id: 'lab-other' }).id, { id: 'lab-foreign' });
	const target = world.registerMember(guild.id, {
		user: apiUser({ id: 'lab-target' }),
		nick: 'kept',
		joinedAt: '2020-01-01T00:00:00.000Z',
	});
	target.flags = 17;
	world.registerBotMember(guild.id);

	let updateCount = 0;
	const updated = createEvent({ data: { name: 'guildMemberUpdate' }, run: () => void updateCount++ });
	await using bot = await createMockBot({ world, events: [updated] });

	const change = (roleId: string, userId = target.user.id) => ({ guildId: guild.id, userId, roleId });
	const roles = async () => ({
		world: bot.world.query.member({ guildId: guild.id, userId: target.user.id })?.roles,
		cache: (await bot.client.cache.members?.raw(target.user.id, guild.id))?.roles,
	});
	const assignByRest = () =>
		bot.rest.request('PUT', `/guilds/${guild.id}/members/${target.user.id}/roles/${assigned.id}`);

	await expect(bot.admin.addMemberRole(change(foreign.id))).rejects.toThrow(/not in guild/);

	await bot.admin.addMemberRole(change(assigned.id));
	expect(await roles()).toEqual({ world: [assigned.id], cache: [assigned.id] });
	expect(await bot.client.cache.members?.raw(target.user.id, guild.id)).toMatchObject({
		nick: 'kept',
		joined_at: target.joined_at,
		flags: 17,
	});
	expect(updateCount).toBe(1);
	await bot.admin.removeMemberRole(change(assigned.id));
	expect(await roles()).toEqual({ world: [], cache: [] });

	await expectDiscordError(assignByRest(), DiscordErrors.MissingPermissions);
	await bot.admin.addMemberRole(change(manage.id, bot.client.botId));
	await assignByRest();
	expect(await roles()).toEqual({ world: [assigned.id], cache: [assigned.id] });
});

test('observe reports REST/world/interaction/dispatch events, isolates observer errors, and tracks collector lifecycle', async () => {
	let stopCollector: (() => void) | undefined;

	@Declare({ name: 'lab-collect', description: 'Wait for a button' })
	class Collect extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({
				content: 'choose',
				components: [
					new ActionRow().setComponents([
						new Button().setCustomId('lab-choice').setLabel('Choose').setStyle(ButtonStyle.Primary),
					]),
				],
			});
			const message = await ctx.fetchResponse();
			const collector = message.createComponentCollector();
			collector.run('lab-choice', async interaction => {
				await interaction.write({ content: 'chosen' });
			});
			stopCollector = () => collector.stop();
		}
	}

	@Declare({ name: 'lab-late-collect', description: 'Collects again after cancel' })
	class LateCollect extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({
				content: 'choose late',
				components: [
					new ActionRow().setComponents([
						new Button().setCustomId('lab-late').setLabel('Choose').setStyle(ButtonStyle.Primary),
					]),
				],
			});
			const message = await ctx.fetchResponse();
			const choice = await message.createComponentCollector().waitFor('lab-late');
			if (choice === null) message.createComponentCollector().run('lab-late', () => {});
		}
	}

	const bot = await createMockBot({ commands: [Collect, LateCollect] });
	const events: MockBotEvent[] = [];
	const collectorChanges: string[] = [];
	const unsubscribe = bot.observe(event => {
		events.push(event);
		if (event.type === 'interaction' && event.change.kind === 'collector') collectorChanges.push(event.change.phase);
	});
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const unsubscribeBad = bot.observe(() => {
		throw new Error('observer failed');
	});

	try {
		await bot.client.messages.write('observed-channel', { content: 'first' });
		expect(warn).toHaveBeenCalledWith('[@slipher/testing] observer failed:', expect.any(Error));
		expect(events.some(e => e.type === 'rest' && e.phase === 'request')).toBe(true);
		expect(events.some(e => e.type === 'rest' && e.phase === 'settled')).toBe(true);
		unsubscribeBad();

		const counted: MockBotEvent[] = [];
		const unsubscribeCounted = bot.observe(event => counted.push(event));
		await bot.client.messages.write('observed-channel', { content: 'second' });
		const count = counted.length;
		expect(count).toBeGreaterThan(0);
		const othersBefore = events.length;
		unsubscribeCounted();
		await bot.client.messages.write('observed-channel', { content: 'third' });
		expect(counted).toHaveLength(count);
		expect(events.length).toBeGreaterThan(othersBefore);

		await bot.slash({ name: 'lab-collect' });
		expect(bot.pendingInteractions().collectors).toMatchObject([{ kind: 'run', customIds: ['lab-choice'] }]);
		stopCollector?.();
		expect(bot.pendingInteractions().collectors).toEqual([]);

		await bot.slash({ name: 'lab-collect' });
		await bot.reset();
		expect(bot.pendingInteractions().collectors).toEqual([]);
		expect(collectorChanges).toEqual(['opened', 'closed', 'opened', 'closed']);

		await bot.slash({ name: 'lab-late-collect' });
		expect(bot.pendingInteractions().collectors).toMatchObject([{ kind: 'waitFor' }]);
		await bot.close();
		expect(bot.pendingInteractions().collectors).toEqual([]);
		expect(collectorChanges).toEqual(['opened', 'closed', 'opened', 'closed', 'opened', 'closed']);
	} finally {
		unsubscribeBad();
		unsubscribe();
		warn.mockRestore();
		await bot.close();
	}
});

test('pending modals track opening identity across collectors, returned handlers, replacements, raw openers, and reset', async () => {
	const world = mockWorld();
	const guild = world.registerGuild({ id: 'modal-life-guild', everyonePermissions: ['ViewChannel'] });
	const channel = world.registerChannel(guild.id);
	const actor = world.registerMember(guild.id, { user: apiUser({ id: 'modal-life-user' }) });
	const rawMember = world.registerMember(guild.id, { user: apiUser({ id: 'raw-modal-user' }) });

	const makeModal = (customId: string, field: string, reply: string) =>
		new Modal()
			.setCustomId(customId)
			.setTitle(customId)
			.setComponents([
				new Label().setLabel(field).setComponent(new TextInput({ custom_id: field, style: TextInputStyle.Short })),
			])
			.run(async submit => {
				if (submit) await submit.write({ content: reply });
			});

	@Declare({ name: 'modal-panel', description: 'Open modal buttons' })
	class Panel extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({
				content: 'panel',
				components: [
					new ActionRow<Button>().setComponents(
						new Button().setCustomId('open-details').setLabel('Open').setStyle(ButtonStyle.Primary),
						new Button().setCustomId('replace-details').setLabel('Replace').setStyle(ButtonStyle.Primary),
						new Button().setCustomId('collect-tos').setLabel('Collect').setStyle(ButtonStyle.Primary),
					),
				],
			});
		}
	}

	class Open extends ComponentCommand {
		componentType = 'Button' as const;
		customId = 'open-details';
		async run(ctx: ComponentContext<'Button'>) {
			await ctx.interaction.modal(makeModal('button-details', 'name', 'submitted'));
		}
	}

	class Replace extends ComponentCommand {
		componentType = 'Button' as const;
		customId = 'replace-details';
		async run(ctx: ComponentContext<'Button'>) {
			await ctx.interaction.modal(makeModal('replacement-details', 'email', 'replacement submitted'));
		}
	}

	class CollectTos extends ComponentCommand {
		componentType = 'Button' as const;
		customId = 'collect-tos';
		async run(ctx: ComponentContext<'Button'>) {
			const tos = await ctx.write(
				{
					content: 'Terms',
					components: [
						new ActionRow<Button>().setComponents(
							new Button().setCustomId('agree-tos').setLabel('Agree').setStyle(ButtonStyle.Primary),
						),
					],
				},
				true,
			);
			const agreed = await tos.createComponentCollector().waitFor('agree-tos');
			if (!agreed) return;
			await agreed.modal(
				makeModal('tos-details', 'name', 'joined').run(async submit => {
					if (!submit) return;
					await submit.write({ content: 'joined', flags: MessageFlags.Ephemeral });
					await submit.followup({ content: 'welcome', flags: MessageFlags.Ephemeral });
				}),
			);
		}
	}

	await using bot = await createMockBot({ commands: [Panel], components: [Open, Replace, CollectTos], world });
	const events: MockBotEvent[] = [];
	bot.observe(event => events.push(event));
	const target = { guildId: guild.id, channel, user: actor.user };

	await bot.slash({ name: 'modal-panel', ...target });
	const panel = bot.conversation({ userId: actor.user.id, channelId: channel.id }).messages.at(-1);

	await bot.clickButton('open-details', { ...target, source: panel?.id });
	const modalCallback = bot.restCalls().findLast(a => (a.body as { type?: number } | undefined)?.type === 9);
	await vi.waitFor(() => {
		expect(events).toContainEqual(
			expect.objectContaining({ type: 'dispatch', phase: 'end', dispatchId: modalCallback?.dispatchId }),
		);
	});
	expect(bot.pendingInteractions().modals).toMatchObject([
		{ userId: actor.user.id, customId: 'button-details', source: { messageId: panel?.id, customId: 'open-details' } },
	]);
	await expect(
		bot.submitModal('button-details', { name: 'Bob' }, { user: apiUser({ id: 'other-modal-user' }) }),
	).rejects.toThrow(/is not available in the current state for user/);

	await bot.clickButton('replace-details', { ...target, source: panel?.id });
	expect(bot.pendingInteractions().modals).toMatchObject([{ userId: actor.user.id, customId: 'replacement-details' }]);
	await expect(bot.submitModal('replacement-details', { name: 'Alice' }, { user: actor.user })).rejects.toThrow(
		/not inputs on the displayed modal/,
	);
	expect(await bot.submitModal('replacement-details', { email: 'a@b.c' }, { user: actor.user })).toMatchObject({
		content: 'replacement submitted',
	});
	expect(bot.pendingInteractions().modals).toEqual([]);

	// Collector continuation opening a modal keeps the opening interaction identity
	await bot.clickButton('collect-tos', { ...target, source: panel?.id });
	const tos = bot.conversation({ userId: actor.user.id, channelId: channel.id }).messages.at(-1);
	const before = bot.restCalls().length;
	await bot.clickButton('agree-tos', { ...target, source: tos?.id });
	const tosCallback = bot
		.restCalls()
		.slice(before)
		.find(a => (a.body as { type?: number } | undefined)?.type === 9);
	const tosCallbackId = tosCallback?.route.match(/^\/interactions\/([^/]+)\//)?.[1];
	expect(tosCallbackId).toBeTruthy();
	expect(bot.pendingInteractions().collectors).toEqual([]);
	const [tosPending] = bot.pendingInteractions().modals;
	expect(tosPending).toMatchObject({
		userId: actor.user.id,
		interactionId: tosCallbackId,
		customId: 'tos-details',
		source: { messageId: tos?.id, customId: 'agree-tos' },
	});
	expect(tosPending.payload).toEqual((tosCallback?.body as { data?: unknown } | undefined)?.data);
	await bot.submitModal('tos-details', { name: 'Alice' }, target);
	expect(bot.pendingInteractions().modals).toEqual([]);
	const tosOwner = bot.conversation({ userId: actor.user.id, channelId: channel.id });
	expect(tosOwner.messages.filter(message => message.visibility === 'ephemeral')).toMatchObject([
		{ ownerId: actor.user.id, payload: { content: 'joined' } },
		{ ownerId: actor.user.id, payload: { content: 'welcome' } },
	]);
	expect(tosOwner.diagnostics.some(diagnostic => diagnostic.startsWith('ephemeral-owner-unknown'))).toBe(false);

	// Raw opener completing can be replaced by a session dispatch, and reset clears pending modals
	const rawOpener = bot
		.actor({ user: rawMember.user, guildId: guild.id, channel, session: false })
		.clickButton('open-details', { allowSyntheticSource: true });
	await rawOpener.untilModal();
	await rawOpener;
	await bot.clickButton('replace-details', {
		user: rawMember.user,
		guildId: guild.id,
		channel,
		allowSyntheticSource: true,
	});
	expect(bot.pendingInteractions().modals).toMatchObject([{ customId: 'replacement-details' }]);
	await bot.reset();
	expect(bot.pendingInteractions().modals).toEqual([]);
});

test('commandSchemas returns full JSON after deferred directory loading and keeps nested choices', async () => {
	const choices = [
		{ name: 'Fast', value: 'fast' },
		{ name: 'Slow', value: 'slow' },
	] as const;
	const options = { speed: createStringOption({ description: 'Speed', required: true, choices }) };
	@Declare({ name: 'set', description: 'Set mode' })
	@Group('mode')
	@Options(options)
	class SetMode extends SubCommand {
		async run(ctx: CommandContext<typeof options>) {
			await ctx.write({ content: ctx.options.speed });
		}
	}
	@Declare({ name: 'lab-config', description: 'Configure lab' })
	@Groups({ mode: { defaultDescription: 'Mode' } })
	@Options([SetMode])
	class Config extends Command {}

	await using bot = await createMockBot({ commands: [Config] });
	const schemas = await bot.commandSchemas();
	expect(schemas.find(schema => schema.name === 'lab-config')).toMatchObject({
		options: [{ name: 'mode', options: [{ name: 'set', options: [{ name: 'speed', choices }] }] }],
	});

	await using directoryBot = await createMockBot({
		commandsDir: join(process.cwd(), 'test/fixtures/e2e-commands'),
		loadModule: path => import(path),
	});
	expect(directoryBot.registeredCommands().some(entry => !entry.loaded)).toBe(true);
	const dirSchemas = await directoryBot.commandSchemas();
	expect(dirSchemas.some(schema => schema.name === 'catalog')).toBe(true);
	expect(dirSchemas.some(schema => schema.name === 'ping')).toBe(true);
});
