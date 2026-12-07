import {
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	ContextMenuCommand,
	createMiddleware,
	createPlugin,
	createSharedKey,
	Declare,
	EntryPointCommand,
	type MenuCommandContext,
	ModalCommand,
	type ModalContext,
	type UserCommandInteraction,
} from 'seyfert';
import { ApplicationCommandType, EntryPointCommandHandlerType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiUser } from '../../src/bot/payloads';

function makeTrackerPlugin() {
	const state = { setupRan: false, teardownRan: false };
	const plugin = createPlugin({
		name: 'slipher-test-tracker',
		setup(client) {
			state.setupRan = true;
			(client as unknown as Record<string, unknown>).trackerSurface = 'contributed-by-setup';
		},
		teardown() {
			state.teardownRan = true;
		},
		register(api) {
			api.events.on('messageCreate', () => {});
		},
	});
	return { plugin, state };
}

function pluginCtxValue(ctx: unknown): string {
	return (ctx as { pluginCtxValue: string }).pluginCtxValue;
}

describe('plugins', () => {
	test('plugin lifecycle: setup, bot.plugins, registeredEvents, teardownPlugins, close, and clientOptions rejection', async () => {
		const { plugin, state } = makeTrackerPlugin();
		const bot = await createMockBot({ plugins: [plugin] });
		expect(state.setupRan).toBe(true);
		expect((bot.client as unknown as Record<string, unknown>).trackerSurface).toBe('contributed-by-setup');
		expect(bot.plugins.find(entry => entry.name === 'slipher-test-tracker')?.plugin).toBe(plugin);
		expect(bot.registeredEvents()).toContain('MESSAGE_CREATE');
		expect(state.teardownRan).toBe(false);

		await bot.teardownPlugins();
		expect(state.teardownRan).toBe(true);
		await bot.close();

		const second = makeTrackerPlugin();
		const bot2 = await createMockBot({ plugins: [second.plugin] });
		await bot2.close();
		expect(second.state.teardownRan).toBe(true);

		const ignored = makeTrackerPlugin();
		// @ts-expect-error plugin loading must use createMockBot({ plugins }).
		await using ignoredBot = await createMockBot({ clientOptions: { plugins: [ignored.plugin] } });
		expect(ignored.state.setupRan).toBe(false);
		expect(ignoredBot.plugins).toEqual([]);
	});

	test('createMockBot drives plugin startup hooks without opening the gateway', async () => {
		const calls: string[] = [];
		const readyClients: unknown[] = [];

		@Declare({ name: 'lifecycle-ping', description: 'Lifecycle ping' })
		class LifecyclePingCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'pong' });
			}
		}

		class LifecycleButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'lifecycle-button';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'clicked' });
			}
		}

		const plugin = createPlugin({
			name: 'slipher-startup-hooks',
			register(api) {
				api.hooks.on('plugins:ready', client => {
					readyClients.push(client);
					calls.push('plugins:ready');
				});
				api.hooks.on('commands:beforeLoad', (_client, dir) => {
					calls.push(`commands:beforeLoad:${dir ?? '<none>'}`);
				});
				api.hooks.on('commands:afterLoad', metadata => {
					calls.push(`commands:afterLoad:${metadata.total}`);
				});
				api.hooks.on('components:afterLoad', metadata => {
					calls.push(`components:afterLoad:${metadata.total}`);
				});
			},
		});

		await using bot = await createMockBot({
			plugins: [plugin],
			commands: [LifecyclePingCommand],
			components: [LifecycleButton],
		});

		expect(readyClients).toEqual([bot.client]);
		expect(calls).toEqual([
			'plugins:ready',
			'commands:beforeLoad:<none>',
			'commands:afterLoad:1',
			'components:afterLoad:1',
		]);
		expect(bot.gateway.sent).toEqual([]);
		expect((await bot.slash({ name: 'lifecycle-ping' })).content).toBe('pong');
	});

	test('plugin shared values are lazy, cached, disposed on close, reject conflicts, and support explicit override', async () => {
		const containerKey = createSharedKey<{ id: string; createdAt: number }>()('slipher-test-container');
		const conflictKey = createSharedKey<string>()('slipher-test-shared-conflict');
		let factories = 0;
		const disposed: string[] = [];

		const provider = createPlugin({
			name: 'slipher-shared-provider',
			register(api) {
				api.shared.set(containerKey, () => ({ id: 'container-1', createdAt: ++factories }), {
					dispose: value => void disposed.push(value.id),
				});
				api.shared.set(conflictKey, () => 'first');
				api.shared.set(conflictKey, () => 'override', { override: true });
			},
		});

		const bot = await createMockBot({ plugins: [provider] });
		expect(bot.client.shared.has(containerKey)).toBe(true);
		expect(factories).toBe(0);
		const first = bot.client.shared.unwrap(containerKey);
		expect(bot.client.shared.unwrap(containerKey)).toBe(first);
		expect(first).toEqual({ id: 'container-1', createdAt: 1 });
		expect(bot.client.shared.unwrap(conflictKey)).toBe('override');
		await bot.close();
		expect(disposed).toEqual(['container-1']);

		const conflictA = createPlugin({ name: 'shared-a', register: api => void api.shared.set(conflictKey, () => 'a') });
		const conflictB = createPlugin({ name: 'shared-b', register: api => void api.shared.set(conflictKey, () => 'b') });
		await expect(createMockBot({ plugins: [conflictA, conflictB] })).rejects.toThrow(/already claimed/);
	});

	test('plugin ctx extensions reach every surface and plugin lang contributions merge into locale tables', async () => {
		@Declare({ name: 'ctx-slash', description: 'Reads plugin ctx and lang' })
		class CtxSlashCommand extends Command {
			async run(ctx: CommandContext) {
				const values = ctx.t.get() as unknown as { plugin: { greeting: string } };
				await ctx.write({ content: `slash:${pluginCtxValue(ctx)}:${values.plugin.greeting}` });
			}
		}

		@Declare({ name: 'ctx-prefix', description: 'Reads plugin ctx from prefix' })
		class CtxPrefixCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: `prefix:${pluginCtxValue(ctx)}` });
			}
		}

		class CtxUserMenu extends ContextMenuCommand {
			type = ApplicationCommandType.User as const;
			name = 'Ctx User';
			async run(ctx: MenuCommandContext<UserCommandInteraction>) {
				await ctx.write({ content: `menu:${pluginCtxValue(ctx)}` });
			}
		}

		class CtxEntryPoint extends EntryPointCommand {
			name = 'ctx-entry';
			description = 'Reads plugin ctx from entry point';
			handler = EntryPointCommandHandlerType.AppHandler;
			async run(ctx: Parameters<NonNullable<EntryPointCommand['run']>>[0]) {
				await ctx.write({ content: `entry:${pluginCtxValue(ctx)}` });
			}
		}

		class CtxButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'ctx-button';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: `button:${pluginCtxValue(ctx)}` });
			}
		}

		class CtxModal extends ModalCommand {
			customId = 'ctx-modal';
			async run(ctx: ModalContext) {
				await ctx.write({ content: `modal:${pluginCtxValue(ctx)}` });
			}
		}

		const plugin = createPlugin({
			name: 'slipher-ctx-lang-plugin',
			ctx: { pluginCtxValue: () => 'ctx-ok' },
			register(api) {
				api.langs.contribute('es-ES', { greeting: 'Hola desde plugin' }, { prefix: 'plugin' });
			},
		});

		await using bot = await createMockBot({
			plugins: [plugin],
			commands: [CtxSlashCommand, CtxPrefixCommand, CtxUserMenu, CtxEntryPoint],
			components: [CtxButton, CtxModal],
			prefixes: ['!'],
			langs: { 'en-US': { base: 'Base' } },
			defaultLang: 'en-US',
		});

		await expect(bot.slash({ name: 'ctx-slash', locale: 'es-ES' })).resolves.toMatchObject({
			content: 'slash:ctx-ok:Hola desde plugin',
		});
		await expect(bot.say('!ctx-prefix')).resolves.toMatchObject({ content: 'prefix:ctx-ok' });
		await expect(bot.userMenu({ name: 'Ctx User', target: apiUser({ id: 'ctx-target' }) })).resolves.toMatchObject({
			content: 'menu:ctx-ok',
		});
		await expect(bot.entryPoint({ name: 'ctx-entry' })).resolves.toMatchObject({ content: 'entry:ctx-ok' });
		await bot.reset();
		await expect(bot.clickButton('ctx-button', { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'button:ctx-ok',
		});
		await expect(bot.submitModal('ctx-modal', {}, { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'modal:ctx-ok',
		});
	});

	test('plugin middlewares cover declared, global, dynamic, and denial paths', async () => {
		const calls: string[] = [];
		const declaredGuard = createMiddleware<void>(middle => {
			calls.push('declared');
			middle.next();
		});
		const globalGuard = createMiddleware<void>(middle => {
			calls.push('global');
			middle.next();
		});
		const dynamicBlocker = createMiddleware<void>(middle => {
			calls.push('dynamic');
			middle.stop('blocked-by-plugin');
		});

		@Declare({ name: 'plugin-guarded', description: 'Uses plugin middlewares' })
		class PluginGuardedCommand extends Command {
			middlewares = ['declaredGuard', 'dynamicBlocker'] as never[];
			async onMiddlewaresError(ctx: CommandContext, error: string, metadata: { middleware: string; scope: string }) {
				calls.push(`command-error:${error}:${metadata.middleware}:${metadata.scope}`);
				await ctx.write({ content: `denied:${error}:${metadata.middleware}:${metadata.scope}` });
			}
			async run(ctx: CommandContext) {
				calls.push('run');
				await ctx.write({ content: 'should-not-run' });
			}
		}

		const plugin = createPlugin({
			name: 'slipher-plugin-middlewares',
			middlewares: { declaredGuard, globalGuard },
			globalMiddlewares: ['globalGuard'],
			register(api) {
				api.middlewares.add('dynamicBlocker', dynamicBlocker);
				api.commands.observe({
					onMiddlewaresError(_ctx, error, metadata) {
						calls.push(`observer-error:${error}:${metadata.middleware}:${metadata.scope}`);
					},
				});
			},
		});

		await using bot = await createMockBot({ plugins: [plugin], commands: [PluginGuardedCommand] });
		const result = await bot.slash({ name: 'plugin-guarded' });
		expect(result.content).toBe('denied:blocked-by-plugin:dynamicBlocker:command');
		expect(calls).toEqual([
			'global',
			'declared',
			'dynamic',
			'command-error:blocked-by-plugin:dynamicBlocker:command',
			'observer-error:blocked-by-plugin:dynamicBlocker:command',
		]);
	});
});
