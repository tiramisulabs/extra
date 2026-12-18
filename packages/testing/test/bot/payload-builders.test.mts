import { ApplicationCommandOptionType, ComponentType, InteractionType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import {
	buttonInteraction,
	chatInputInteraction,
	menuActionItemInteraction,
	modalSubmitInteraction,
	selectMenuInteraction,
	userOption,
} from '../../src/bot/interactions';
import { apiChannel, apiGuild, apiMember, apiMessage, apiUser } from '../../src/bot/payloads';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('payload and interaction builders', () => {
	test('api factories link guilds, channels, users, members, and messages with unique ids', () => {
		const a = apiUser();
		const b = apiUser({ username: 'socram', globalName: null, bot: true });
		expect(a.id).not.toBe(b.id);
		expect(a).toMatchObject({ username: 'slipher-test-user', global_name: 'Slipher Test User', bot: false });
		expect(b).toMatchObject({ username: 'socram', global_name: null, bot: true });

		const guild = apiGuild({ name: 'Slipher Lab' });
		const channel = apiChannel({ guildId: guild.id });
		const member = apiMember({ user: a });
		const message = apiMessage({ author: a, content: 'hi' });

		expect(guild).toMatchObject({ name: 'Slipher Lab', preferred_locale: 'en-US' });
		expect(channel).toMatchObject({ guild_id: guild.id, type: 0 });
		expect(member).toMatchObject({ user: { id: a.id }, roles: [] });
		expect(message).toMatchObject({ author: { id: a.id }, content: 'hi', type: 0 });
	});

	test('chatInputInteraction encodes primitives, resolved users, nested groups/subcommands, and DMs', () => {
		const primitives = chatInputInteraction({
			name: 'config',
			options: { key: 'volume', amount: 3, exact: 1.5, enabled: true },
		});
		expect(primitives).toMatchObject({ type: 2, data: { name: 'config', type: 1 } });
		expect(primitives.data.options).toEqual([
			{ name: 'key', type: 3, value: 'volume' },
			{ name: 'amount', type: ApplicationCommandOptionType.Integer, value: 3 },
			{ name: 'exact', type: 10, value: 1.5 },
			{ name: 'enabled', type: ApplicationCommandOptionType.Boolean, value: true },
		]);
		expect(primitives.token).toContain('slipher');

		const target = { id: '42', username: 'target', global_name: null, discriminator: '0', avatar: null, bot: false };
		const withUser = chatInputInteraction({ name: 'ban', options: { user: userOption(target) } });
		expect(withUser.data.options).toEqual([{ name: 'user', type: 6, value: '42' }]);
		expect(withUser.data.resolved?.users?.['42']).toMatchObject({ username: 'target' });

		const nested = chatInputInteraction({
			name: 'admin',
			group: 'users',
			subcommand: 'kick',
			options: { reason: 'spam' },
		});
		expect(nested.data.options).toEqual([
			{
				name: 'users',
				type: 2,
				options: [{ name: 'kick', type: 1, options: [{ name: 'reason', type: 3, value: 'spam' }] }],
			},
		]);

		const dm = chatInputInteraction({ name: 'ping', guildId: null });
		expect(dm.guild_id).toBeUndefined();
		expect(dm.member).toBeUndefined();
		expect(dm.user).toBeDefined();
	});

	test('component and modal builders preserve source numeric IDs, field order, and legacy action-row wrappers', () => {
		const message = apiMessage({
			components: [
				{ type: 1, id: 1, components: [{ type: 2, id: 2, style: 1, custom_id: 'open', label: 'Open' }] },
				{
					type: 1,
					id: 3,
					components: [{ type: 3, id: 4, custom_id: 'choose', options: [{ label: 'One', value: 'one' }] }],
				},
			],
		});

		const button = buttonInteraction({ customId: 'open', message });
		expect(button).toMatchObject({ type: 3, data: { custom_id: 'open', component_type: 2, id: 2 } });

		// A menu action item sits two wrappers deep (overflow menu group inside a section accessory); its id still
		// comes from the rendered node, and the click carries no values.
		const menuMessage = apiMessage({
			components: [
				{
					type: 9,
					id: 10,
					components: [{ type: 10, id: 11, content: 'Member' }],
					accessory: {
						type: 25,
						id: 12,
						groups: [{ components: [{ type: 26, id: 13, custom_id: 'kick', label: 'Kick' }] }],
					},
				},
			],
		});
		expect(menuActionItemInteraction({ customId: 'kick', message: menuMessage }).data).toEqual({
			custom_id: 'kick',
			component_type: 26,
			id: 13,
		});
		expect(selectMenuInteraction({ customId: 'choose', values: ['one'], message }).data.id).toBe(4);

		const simpleModal = modalSubmitInteraction({ customId: 'feedback', fields: { rating: '5' } });
		expect(simpleModal.type).toBe(InteractionType.ModalSubmit);
		expect(simpleModal.data.components).toEqual([
			{ type: ComponentType.Label, component: { type: ComponentType.TextInput, custom_id: 'rating', value: '5' } },
		]);

		const parity = modalSubmitInteraction(
			{ customId: 'parity', fields: { confirm: false, legacy: 'ok', radio: 'a' } },
			[
				{ type: 1, id: 1, components: [{ type: 4, id: 2, custom_id: 'legacy' }] },
				{ type: 18, id: 103, component: { type: 21, id: 104, custom_id: 'radio' } },
				{ type: 18, id: 107, component: { type: 23, id: 108, custom_id: 'confirm' } },
			],
		);
		expect(parity.data?.components).toEqual([
			{ type: 1, id: 1, components: [{ type: 4, id: 2, custom_id: 'legacy', value: 'ok' }] },
			{ type: 18, id: 103, component: { type: 21, id: 104, custom_id: 'radio', value: 'a' } },
			{ type: 18, id: 107, component: { type: 23, id: 108, custom_id: 'confirm', value: false } },
		]);

		// A rendered color picker owns `null` (an unselected optional picker); without a definition `null` stays a radio.
		const colors = [
			{ type: 18, id: 1, component: { type: 28, id: 2, custom_id: 'accent' } },
			{ type: 18, id: 3, component: { type: 28, id: 4, custom_id: 'banner', required: false } },
		];
		expect(
			modalSubmitInteraction({ customId: 'theme', fields: { banner: null, accent: 0x57f287 } }, colors).data
				?.components,
		).toEqual([
			{ type: 18, id: 1, component: { type: 28, id: 2, custom_id: 'accent', value: 0x57f287 } },
			{ type: 18, id: 3, component: { type: 28, id: 4, custom_id: 'banner', value: null } },
		]);
		expect(modalSubmitInteraction({ customId: 'theme', fields: { accent: 0 } }).data?.components).toEqual([
			{ type: 18, component: { type: 28, custom_id: 'accent', value: 0 } },
		]);
		for (const invalid of ['#57f287', 0x1000000, -1, 1.5])
			expect(() => modalSubmitInteraction({ customId: 'theme', fields: { accent: invalid } }, colors)).toThrow(
				/"accent" needs a color picker RGB integer/,
			);
	});
});
