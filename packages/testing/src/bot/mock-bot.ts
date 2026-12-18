import {
	type APIInteraction,
	type APIInteractionResponse,
	ApplicationCommandType,
	Client,
	type GatewayDispatchPayload,
	InteractionResponseType,
	InteractionType,
	SubCommand,
} from 'seyfert';
import { HandleCommand } from 'seyfert/lib/commands/handle';
import { registerRenderedSource } from '../rendered-output/source';
import type { SubcommandClassRoute } from './bot-support';
import { selectTypeForInteraction } from './component-tree';
import { TEST_CHANNEL_ID, TEST_GUILD_ID } from './constants';
import {
	type Actor,
	type ActorOptions,
	type AutocompleteResult,
	type CapturedReply,
	type ComponentSourceOptions,
	type Dispatcher,
	type DispatchMessageOptions,
	type DispatchResult,
	type EmitEventOptions,
	type EventDispatchResult,
	INTERACTION_WEBHOOK_ROUTES,
	type MenuCommandClass,
	type MenuOptions,
	type MenuResultFor,
	type MessageMenuResult,
	type MessagePart,
	type MockSubCommandClass,
	type ModalSubmitOptions,
	type OutgoingMessage,
	type SayResult,
	type SlashClassOptions,
	type SlashCommandClass,
	type UserMenuResult,
} from './contracts';
import { Dispatch } from './dispatch';
import { type DispatchContext, dispatchStore, nextDispatchId } from './dispatch-context';
import { beginInputShutdown, endInputShutdown } from './hooks';
import {
	type ApiInteractionPayload,
	type AutocompleteInteractionOptions,
	autocompleteInteraction,
	type BaseInteractionOptions,
	type ButtonInteractionOptions,
	buttonInteraction,
	type ChatInputInteractionOptions,
	chatInputInteraction,
	type EntryPointInteractionOptions,
	entryPointInteraction,
	type MenuActionItemInteractionOptions,
	type MessageCommandInteractionOptions,
	type ModalFields,
	type ModalSubmitInteractionOptions,
	menuActionItemInteraction,
	messageCommandInteraction,
	modalSubmitInteraction,
	type SelectMenuInteractionOptions,
	selectMenuInteraction,
	type UserCommandInteractionOptions,
	userCommandInteraction,
} from './interactions';
import { isEphemeral } from './message-flags';
import { MockBotDispatchCore } from './mock-bot-dispatch';
import type { ComponentVerb } from './mock-bot-surface';
import type { ModalOpenerSource } from './observation';
import { CommandOptionType, prepareAutocompleteOptions, prepareChatInputOptions } from './option-validation';
import {
	type ApiChannel,
	type ApiMember,
	type ApiMessage,
	type ApiUser,
	apiChannel,
	apiMember,
	apiMessage,
	apiUser,
	memberOptionsFrom,
} from './payloads';
import {
	firstRestCall,
	isOutgoingMessagePost,
	MockApiError,
	type RecordedAction,
	type RestCalls,
	type RouteMatcher,
} from './rest';
import { FOLLOWUP_ROUTE, Routes, WEBHOOK_MESSAGE_ROUTE } from './routes';
import { resolveModalSelects, resolveSelectResolved } from './select-resolved';
import {
	asUsingClient,
	eventsInternals,
	modalRegistry,
	normalizeGatewayEventName,
	pluginEventNames,
} from './seyfert-internals';
import { numberValue } from './state';
import { cloneWorld, seedWorld, WorldBuilder, type WorldData } from './world';
import { applyWorldEvent, WORLD_EVENT_NAMES } from './world-events';

const INPUT_SHUTDOWN_GRACE_MS = 250;
const realSetTimeout = setTimeout.bind(globalThis);
const realClearTimeout = clearTimeout.bind(globalThis);

type CommandDataOptions = NonNullable<ApiInteractionPayload['data']['options']>;

/** Identify what opened a modal, so two modals with the same customId stay distinguishable. */
function openerSource(payload: ApiInteractionPayload): ModalOpenerSource {
	const { data } = payload;
	if (payload.type === InteractionType.MessageComponent) {
		return {
			channelId: payload.channel_id,
			...(payload.message ? { messageId: payload.message.id } : {}),
			...(data.custom_id ? { customId: data.custom_id } : {}),
			...(data.values ? { values: [...data.values] } : {}),
		};
	}
	if (payload.type === InteractionType.ApplicationCommand && data.type === ApplicationCommandType.ChatInput) {
		return {
			channelId: payload.channel_id,
			...(data.name ? { commandName: data.name } : {}),
			...chatInputRoute(data.options ?? []),
		};
	}
	return { channelId: payload.channel_id };
}

/** The group/subcommand path of a chat-input command and its leaf options, sorted by name. */
function chatInputRoute(options: CommandDataOptions): Pick<ModalOpenerSource, 'group' | 'subcommand' | 'options'> {
	const group = options[0]?.type === CommandOptionType.SubcommandGroup ? options[0] : undefined;
	const groupOptions = group ? (group.options ?? []) : options;
	const subcommand = groupOptions[0]?.type === CommandOptionType.Subcommand ? groupOptions[0] : undefined;
	const leaves = subcommand ? (subcommand.options ?? []) : groupOptions;
	return {
		...(group ? { group: group.name } : {}),
		...(subcommand ? { subcommand: subcommand.name } : {}),
		options: Object.fromEntries(
			leaves
				.flatMap(option => (option.value === undefined ? [] : [[option.name, option.value] as const]))
				.sort(([a], [b]) => a.localeCompare(b)),
		),
	};
}

export class MockBot extends MockBotDispatchCore {
	private actorSessionSequence = 0;
	/** Event names already warned about in {@link emitGatewayEvent}, so a loop reports once, not per iteration. */
	private readonly warnedUnbridged = new Set<string>();

	protected async runInteraction(
		payload: ApiInteractionPayload,
		dispatchId: number,
		causalOwnerDispatchId?: number,
	): Promise<DispatchResult> {
		const isComponentPayload = payload.type === InteractionType.MessageComponent;
		const isModalPayload = payload.type === InteractionType.ModalSubmit;
		const user = payload.member?.user ?? payload.user;
		const userId = user?.id;
		const sessionKey = this.sessions.keyForDispatch(dispatchId);
		const ctx: DispatchContext = {
			dispatchId,
			...(sessionKey === undefined ? {} : { sessionKey }),
			componentCommandExecuted: false,
			collectorMatched: false,
			modalMatched: false,
		};
		this.sessions.captureContext(dispatchId, {
			...(user === undefined ? {} : { user }),
			...(payload.member === undefined ? {} : { member: payload.member }),
			guildId: payload.guild_id ?? null,
			channel: payload.channel,
			locale: payload.locale,
			...(payload.guild_locale === undefined ? {} : { guildLocale: payload.guild_locale }),
			applicationId: payload.application_id,
			permissions: payload.app_permissions,
			...(payload.member?.permissions === undefined ? {} : { memberPermissions: payload.member.permissions }),
			context: payload.context,
			integrationOwners: payload.authorizing_integration_owners,
		});
		// Denial detection: seyfert's __runMiddlewares only resolves on next()/stop(). A guard that
		// replies and returns without calling any of them leaves the chain pending forever, so command.run is
		// structurally never reached and handleCommand.interaction never settles. The installed middleware
		// wrappers settle this promise once a denying middleware's REST surface goes quiescent.
		const denialSettled = new Promise<void>((resolve, reject) => {
			ctx.resolveDenial = resolve;
			ctx.rejectDenial = reject;
		});
		this._state.registerInteractionToken(
			payload.token,
			payload.channel_id,
			payload.type,
			payload.application_id,
			userId === undefined
				? undefined
				: {
						userId,
						interactionId: payload.id,
						source: openerSource(payload),
					},
		);
		if (payload.message) {
			this._state.registerComponentSource(payload.token, payload.message.channel_id, payload.message.id);
		}
		let modalCapturedDuringExecution = false;
		// The builders preserve Discord's payload shape while exposing a wider test input type.
		try {
			await dispatchStore.run(ctx, async () => {
				await Promise.race([
					// No __reply callback: seyfert takes its gateway reply branch and posts the interaction callback
					// through the mock REST (intercepted in defaults), so it returns a real message for with_response
					// exactly like a gateway bot. Replies are captured from that recorded callback action below.
					this.client.handleCommand.interaction(payload as unknown as APIInteraction, -1),
					denialSettled,
				]);
			});
		} finally {
			modalCapturedDuringExecution = this.modalRenderCapturedDispatches.delete(dispatchId);
			if (isModalPayload && userId) {
				if (this.modalOwners.get(userId) === causalOwnerDispatchId) {
					modalRegistry(this.client).delete(userId);
					this.forgetModalOwner(userId);
				}
			}
		}
		if (isModalPayload) {
			await this.drainTokenUntilQuiescent(
				payload.application_id,
				payload.token,
				payload.id,
				dispatchId,
				causalOwnerDispatchId,
			);
		}
		const { componentCommandExecuted, collectorMatched, modalMatched } = ctx;
		// An unhandled error inside the command/component/modal run was captured by the onRunError hook. Fail loud
		// by default so a happy-path test surfaces the bug; 'capture' exposes it on result.error instead.
		if (ctx.error !== undefined && !ctx.errorHandled && this.onCommandError === 'throw') throw ctx.error;
		if (
			isComponentPayload &&
			this.canDetectCollector &&
			this.canDetectComponentCommand &&
			!collectorMatched &&
			!componentCommandExecuted
		) {
			const customId = payload.data.custom_id ?? '(unknown)';
			const verb = payload.data.component_type === 26 ? 'clickMenuItem' : 'clickButton/selectMenu';
			throw new TypeError(`${verb}: ${this.describeUnmatchedComponent('component', customId)}`);
		}
		if (
			isModalPayload &&
			this.canDetectModalCollector &&
			this.canDetectComponentCommand &&
			!modalMatched &&
			!componentCommandExecuted
		) {
			const customId = payload.data.custom_id ?? '(unknown)';
			throw new TypeError(`submitModal: ${this.describeUnmatchedComponent('modal', customId)}`);
		}
		if (!isModalPayload && userId && !modalCapturedDuringExecution) {
			this.captureDisplayedModal(userId, dispatchId);
			this.modalRenderCapturedDispatches.delete(dispatchId);
		}
		return this.buildInteractionResult(payload, dispatchId, ctx);
	}

	protected snapshotInteraction(payload: ApiInteractionPayload, dispatchId: number): DispatchResult {
		return this.buildInteractionResult(payload, dispatchId);
	}

	private buildInteractionResult(
		payload: ApiInteractionPayload,
		dispatchId: number,
		ctx?: DispatchContext,
	): DispatchResult {
		const replies: CapturedReply[] = [];
		// This dispatch owns the actions it stamped, plus any interaction-token-routed action (callback, followups,
		// original-response edits) for THIS interaction's token. The latter may be emitted from a different async
		// frame — e.g. a modal submit whose reply is written inside the opener command's resumed continuation — so
		// the token, which is unique per interaction, is the reliable owner key for those responses.
		const actions = this.rest.actions.filter(
			action => action.dispatchId === dispatchId || this.isInteractionAction(action, payload),
		);
		if (replies.length === 0) {
			const callback = actions.find(
				action => action.method === 'POST' && action.route === `/interactions/${payload.id}/${payload.token}/callback`,
			);
			if (callback?.body) {
				// Seyfert's callback body is the same interaction response union after transport shaping.
				const reply = { body: callback.body as unknown as APIInteractionResponse, files: callback.files };
				replies.push(reply);
				this.materializeInteractionResponse(payload, reply.body);
			}
		}
		const toOutgoingMessage = (action: RecordedAction): OutgoingMessage => this.outgoingMessagePart(action).body;
		const normalizeFiles = (files: unknown): unknown[] | undefined => {
			if (files === undefined) return undefined;
			return Array.isArray(files) ? files : [files];
		};
		const replyToMessagePart = (reply: CapturedReply): MessagePart | undefined => {
			const body = reply.body;
			if (
				body.type !== InteractionResponseType.ChannelMessageWithSource &&
				body.type !== InteractionResponseType.UpdateMessage
			) {
				return undefined;
			}
			const data = 'data' in body ? ((body.data ?? {}) as OutgoingMessage) : {};
			return {
				body: {
					...data,
					...(reply.files ? { files: normalizeFiles(reply.files) } : {}),
				},
				source:
					body.type === InteractionResponseType.UpdateMessage
						? this.messageSourceFrom(payload.message)
						: this.messageSourceFrom(this._state.messageForToken(payload.token)),
			};
		};
		const matchesPayloadWebhookRoute = (route: (typeof INTERACTION_WEBHOOK_ROUTES)[number], action: RecordedAction) => {
			const params = this.rest.matchRouteParams(route, action) as
				| { applicationId: string; interactionToken: string }
				| undefined;
			return params?.applicationId === payload.application_id && params.interactionToken === payload.token;
		};
		const isWebhookMessageEdit = (action: RecordedAction) =>
			action.method === 'PATCH' &&
			WEBHOOK_MESSAGE_ROUTE.test(action.route) &&
			(matchesPayloadWebhookRoute(Routes.editOriginalResponse, action) ||
				matchesPayloadWebhookRoute(Routes.editWebhookMessage, action));
		const isFollowup = (action: RecordedAction) =>
			action.method === 'POST' &&
			FOLLOWUP_ROUTE.test(action.route) &&
			matchesPayloadWebhookRoute(Routes.followup, action);
		const editActions = actions.filter(isWebhookMessageEdit);
		const followupActions = actions.filter(isFollowup);
		const messageActions = actions.filter(action => isWebhookMessageEdit(action) || isFollowup(action));
		const edits = editActions.map(toOutgoingMessage);
		const followups = followupActions.map(toOutgoingMessage);
		const parts = [
			...replies.map(replyToMessagePart).filter((part): part is MessagePart => part !== undefined),
			...messageActions.map(action => this.outgoingMessagePart(action)),
		];
		const messageResult = this.messageParts(actions, parts);
		const command = this.commandLeaf(payload);
		const target = this.commandTarget(payload);
		const denial = ctx?.denial;

		return {
			...messageResult,
			replies,
			edits,
			followups,
			command,
			target,
			denied: denial !== undefined,
			denial,
			...(ctx?.error === undefined ? {} : { error: ctx.error }),
			get reply() {
				return replies[0];
			},
			get deferred() {
				return replies[0]?.body.type === 5 || replies[0]?.body.type === 6;
			},
			get deferredReply() {
				return replies[0]?.body.type === 5;
			},
			get deferredUpdate() {
				return replies[0]?.body.type === 6;
			},
			get ephemeral() {
				// The IMMEDIATE response only (replies[0]) — per the documented contract. A public initial reply with
				// an ephemeral FOLLOWUP is not "ephemeral"; folding followups/edits in here misreported that.
				const first = replies[0];
				const data = first && 'data' in first.body ? (first.body.data as { flags?: number } | undefined) : undefined;
				return isEphemeral(data ?? {});
			},
			get embed() {
				return messageResult.embed;
			},
			get embedView() {
				return messageResult.embedView;
			},
			get modal() {
				const body = replies[0]?.body;
				if (body?.type !== 9) return undefined;
				const data = body.data as { custom_id?: string; title?: string } | undefined;
				return { customId: data?.custom_id, title: data?.title };
			},
			get content() {
				return [...messageResult.messages].reverse().find(message => typeof message.content === 'string')?.content;
			},
		};
	}

	private continuationOptions<O extends BaseInteractionOptions>(
		options: O,
		sessionKeyOverride?: string,
	): { options: O; sessionKey: string } {
		const explicitUser = options.user ?? (options.userId === undefined ? undefined : apiUser({ id: options.userId }));
		const sessionKey =
			sessionKeyOverride ??
			(explicitUser
				? this.sessions.keyForUser(explicitUser.id)
				: (this.sessions.latestSessionKey() ?? this.sessions.keyForUser(this.defaultUser.id)));
		const inherited = this.sessions.context(sessionKey);
		const user = explicitUser ?? inherited?.user ?? this.defaultUser;
		return {
			sessionKey,
			options: {
				...(inherited ?? {}),
				...options,
				user,
			} as O,
		};
	}

	protected assertCommandRegistered(name: string, type: ApplicationCommandType, verb: string): void {
		const registered = this.client.commands.values
			.filter(command => command.type === type)
			.map(command => command.name);
		if (!registered.includes(name)) {
			const typeName = ApplicationCommandType[type] ?? String(type);
			const otherType = this.client.commands.values.find(command => command.name === name && command.type !== type);
			const hint = otherType
				? ` (it IS registered as ${ApplicationCommandType[otherType.type] ?? otherType.type} — use the matching verb)`
				: '';
			throw new TypeError(
				`${verb}: command "${name}" is not registered as ${typeName}${hint}. ` +
					`Registered ${typeName} commands: ${registered.join(', ') || '(none)'}`,
			);
		}
	}

	protected dispatchVia<O extends BaseInteractionOptions, R = DispatchResult>(
		verb: string,
		options: O,
		build: (prepared: O) => ApiInteractionPayload,
	): Dispatch<R> {
		this.assertOpen(verb);
		const prepared = this.applyWorldPermissions({
			applicationId: this.client.applicationId,
			...options,
			// Resolve the invoking user with explicit `user` > `userId` shorthand > default (computed AFTER the
			// spread so it isn't clobbered by the default-user injection).
			user: options.user ?? (options.userId !== undefined ? apiUser({ id: options.userId }) : this.defaultUser),
		});
		return this.dispatchInteraction(build(prepared)) as Dispatch<R>;
	}

	/**
	 * Dispatch a chat-input command by its class, inferring the option-value bag from the command's declared
	 * options — both the `options` you pass here AND the author's `ctx.options` are typed, no cast. The shape is
	 * read from the `run(ctx: CommandContext<typeof options>)` annotation the author already writes (the standard
	 * seyfert idiom); see {@link SlashOptionsOf}. The command's `name` comes from the class, so it is omitted here.
	 *
	 * Without a typed `run` the option bag degrades to an empty record (graceful, no compile error), mirroring the
	 * `menu(Class)` precedent. Pass `{ name, ... }` for concise raw name-based dispatch.
	 */
	slash<C extends SlashCommandClass>(command: C, options?: SlashClassOptions<C>): Promise<DispatchResult>;
	slash(options: ChatInputInteractionOptions): Promise<DispatchResult>;
	async slash<C extends SlashCommandClass>(
		commandOrOptions: C | ChatInputInteractionOptions,
		classOptions?: SlashClassOptions<C>,
	): Promise<DispatchResult> {
		return this.slashInSession(commandOrOptions, classOptions);
	}

	private slashInSession<C extends SlashCommandClass>(
		commandOrOptions: C | ChatInputInteractionOptions,
		classOptions?: SlashClassOptions<C>,
		sessionKey?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performStep(this.createSlashDispatch(commandOrOptions, classOptions), sessionKey);
	}

	protected createSlashDispatch<C extends SlashCommandClass>(
		commandOrOptions: C | ChatInputInteractionOptions,
		classOptions?: SlashClassOptions<C>,
	): Dispatch<DispatchResult> {
		if (typeof commandOrOptions === 'function') return this.dispatchSlashClass(commandOrOptions, classOptions);
		return this.dispatchSlash(commandOrOptions);
	}

	protected dispatchSlashClass<C extends SlashCommandClass>(
		command: C,
		classOptions?: SlashClassOptions<C>,
	): Dispatch<DispatchResult> {
		const instance = new command();
		if (instance instanceof SubCommand) {
			return this.dispatchSubcommandClass(command as MockSubCommandClass, instance, classOptions);
		}
		return this.dispatchSlash({ ...(classOptions ?? {}), name: instance.name } as ChatInputInteractionOptions);
	}

	protected subcommandRouteOptions<C extends SlashCommandClass>(
		route: SubcommandClassRoute,
		classOptions?: SlashClassOptions<C>,
	): ChatInputInteractionOptions {
		return {
			...(classOptions ?? {}),
			name: route.parentName,
			group: route.group,
			subcommand: route.subcommand,
		} as ChatInputInteractionOptions;
	}

	protected dispatchSubcommandClass<C extends SlashCommandClass>(
		command: MockSubCommandClass,
		instance: SubCommand,
		classOptions?: SlashClassOptions<C>,
	): Dispatch<DispatchResult> {
		const route = this.subcommandRouteFor(command, instance, 'slash');
		if (route) return this.dispatchSlash(this.subcommandRouteOptions(route, classOptions));
		if (!this.lazyEnabled || this.loadedAllCommands) {
			return this.dispatchSlash(
				this.subcommandRouteOptions(this.requireSubcommandRoute(command, instance, 'slash'), classOptions),
			);
		}
		const user = this.resolveInvoker(classOptions ?? {});
		return this.dispatchDeferred(user, async () => {
			await this.ensureAllCommandsLoaded();
			const loadedRoute = this.requireSubcommandRoute(command, instance, 'slash');
			const options = this.subcommandRouteOptions(loadedRoute, classOptions);
			this.assertCommandRegistered(options.name, ApplicationCommandType.ChatInput, 'slash');
			const prepared = prepareChatInputOptions(this.client.commands.values, options, this.validateOptions);
			return chatInputInteraction(
				this.applyWorldPermissions({ applicationId: this.client.applicationId, ...prepared, user }),
			);
		});
	}

	protected dispatchSlash(options: ChatInputInteractionOptions): Dispatch<DispatchResult> {
		if (this.lazyEnabled && (!this.commandIsLoaded(options.name) || !this.chatInputSubcommandIsLoaded(options))) {
			const user = this.resolveInvoker(options);
			return this.dispatchDeferred(user, async () => {
				await this.ensureChatInputCommandLoaded(options);
				this.assertCommandRegistered(options.name, ApplicationCommandType.ChatInput, 'slash');
				const prepared = prepareChatInputOptions(this.client.commands.values, options, this.validateOptions);
				return chatInputInteraction(
					this.applyWorldPermissions({ applicationId: this.client.applicationId, ...prepared, user }),
				);
			});
		}
		this.assertCommandRegistered(options.name, ApplicationCommandType.ChatInput, 'slash');
		return this.dispatchVia(
			'slash',
			prepareChatInputOptions(this.client.commands.values, options, this.validateOptions),
			chatInputInteraction,
		);
	}

	autocomplete(options: AutocompleteInteractionOptions): Dispatch<AutocompleteResult> {
		this.assertOpen('autocomplete');
		const withChoices = (result: DispatchResult): AutocompleteResult => {
			const body = result.reply?.body;
			return { ...result, choices: body?.type === 8 ? body.data?.choices : undefined };
		};
		const buildPayload = (): ApiInteractionPayload => {
			this.assertCommandRegistered(options.name, ApplicationCommandType.ChatInput, 'autocomplete');
			const prepared = prepareAutocompleteOptions(this.client.commands.values, options, this.validateOptions);
			return autocompleteInteraction(
				this.applyWorldPermissions({ user: this.defaultUser, applicationId: this.client.applicationId, ...prepared }),
			);
		};
		if (this.lazyEnabled && (!this.commandIsLoaded(options.name) || !this.chatInputSubcommandIsLoaded(options))) {
			return this.dispatchDeferred<AutocompleteResult>(
				this.resolveInvoker(options),
				async () => {
					await this.ensureChatInputCommandLoaded(options);
					return buildPayload();
				},
				withChoices,
			);
		}
		const payload = buildPayload();
		const userId = payload.member?.user.id ?? payload.user?.id;
		const dispatchId = nextDispatchId();
		return this.track(
			new Dispatch({
				rest: this.rest,
				client: this.client,
				userId,
				executor: async () => withChoices(await this.runInteraction(payload, dispatchId)),
				modalWaiter: (id, ownerDispatchId) => this.onModalRegistered(id, ownerDispatchId),
				dispatchId,
			}),
		);
	}

	userMenu(options: UserCommandInteractionOptions): Promise<UserMenuResult> {
		return this.userMenuInSession(options);
	}

	private userMenuInSession(options: UserCommandInteractionOptions, sessionKey?: string): Promise<UserMenuResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performStep(this.createUserMenuDispatch(options), sessionKey);
	}

	protected createUserMenuDispatch(options: UserCommandInteractionOptions): Dispatch<UserMenuResult> {
		const build = (prepared: UserCommandInteractionOptions): ApiInteractionPayload => {
			const targetMember = options.targetMember ?? this.worldMemberFor(prepared.guildId, prepared.target);
			return userCommandInteraction({ ...prepared, ...(targetMember ? { targetMember } : {}) });
		};
		if (this.lazyEnabled && !this.commandIsLoaded(options.name)) {
			return this.lazyMenuDispatch(options, ApplicationCommandType.User, 'userMenu', build) as Dispatch<UserMenuResult>;
		}
		this.assertCommandRegistered(options.name, ApplicationCommandType.User, 'userMenu');
		return this.dispatchVia<UserCommandInteractionOptions, UserMenuResult>('userMenu', options, build);
	}

	messageMenu(options: MessageCommandInteractionOptions): Promise<MessageMenuResult> {
		return this.messageMenuInSession(options);
	}

	private messageMenuInSession(
		options: MessageCommandInteractionOptions,
		sessionKey?: string,
	): Promise<MessageMenuResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performStep(this.createMessageMenuDispatch(options), sessionKey);
	}

	protected createMessageMenuDispatch(options: MessageCommandInteractionOptions): Dispatch<MessageMenuResult> {
		const build = (prepared: MessageCommandInteractionOptions): ApiInteractionPayload => {
			const targetMember = options.targetMember ?? this.worldMemberFor(prepared.guildId, prepared.target?.author);
			return messageCommandInteraction({ ...prepared, ...(targetMember ? { targetMember } : {}) });
		};
		if (this.lazyEnabled && !this.commandIsLoaded(options.name)) {
			return this.lazyMenuDispatch(
				options,
				ApplicationCommandType.Message,
				'messageMenu',
				build,
			) as Dispatch<MessageMenuResult>;
		}
		this.assertCommandRegistered(options.name, ApplicationCommandType.Message, 'messageMenu');
		return this.dispatchVia<MessageCommandInteractionOptions, MessageMenuResult>('messageMenu', options, build);
	}

	/** Lazy counterpart of {@link dispatchVia} for the context-menu dispatchers: load the command, then build. */
	protected lazyMenuDispatch<O extends BaseInteractionOptions>(
		options: O & { name: string },
		type: ApplicationCommandType,
		verb: string,
		build: (prepared: O) => ApiInteractionPayload,
	): Dispatch<DispatchResult> {
		const user = this.resolveInvoker(options);
		return this.dispatchDeferred(user, async () => {
			await this.ensureCommandLoaded(options.name);
			this.assertCommandRegistered(options.name, type, verb);
			const prepared = this.applyWorldPermissions({ applicationId: this.client.applicationId, ...options, user });
			return build(prepared);
		});
	}

	/**
	 * Dispatch a context-menu command by its class, inferring the target kind and result type from the class.
	 *
	 * For the strict, checked typing — `target` constrained to exactly `ApiUser`/`ApiMessage` and a non-optional
	 * `result.target` (`UserMenuResult`/`MessageMenuResult`) — the command must declare its type as a literal:
	 *
	 * ```ts
	 * class ReportUser extends ContextMenuCommand {
	 *   type = ApplicationCommandType.User as const; // ← the `as const` enables narrowing
	 *   name = 'Report User';
	 * }
	 * ```
	 *
	 * Without `as const`, `type` widens to `ApplicationCommandType` and the inference degrades **gracefully**:
	 * `target` accepts `ApiUser | ApiMessage` and the result is the base {@link DispatchResult} (so `result.target`
	 * is optional). The dispatch still runs correctly; you only lose the narrowed compile-time target. See
	 * {@link TargetFor} and {@link MenuResultFor}.
	 */
	menu<C extends MenuCommandClass>(command: C, options: MenuOptions<C> = {}): Promise<MenuResultFor<C>> {
		return this.menuInSession(command, options);
	}

	private menuInSession<C extends MenuCommandClass>(
		command: C,
		options: MenuOptions<C> = {},
		sessionKey?: string,
	): Promise<MenuResultFor<C>> {
		this.assertNoResetInProgress('stateful step');
		const instance = new command();
		if (instance.type === ApplicationCommandType.User) {
			return this.userMenuInSession(
				{
					...options,
					name: instance.name,
				} as UserCommandInteractionOptions,
				sessionKey,
			) as Promise<MenuResultFor<C>>;
		}
		return this.messageMenuInSession(
			{
				...(options as MessageCommandInteractionOptions),
				name: instance.name,
			},
			sessionKey,
		) as Promise<MenuResultFor<C>>;
	}

	protected createMenuDispatch<C extends MenuCommandClass>(
		command: C,
		options: MenuOptions<C> = {},
	): Dispatch<MenuResultFor<C>> {
		const instance = new command();
		if (instance.type === ApplicationCommandType.User) {
			return this.createUserMenuDispatch({
				...options,
				name: instance.name,
			} as UserCommandInteractionOptions) as Dispatch<MenuResultFor<C>>;
		}
		return this.createMessageMenuDispatch({
			...(options as MessageCommandInteractionOptions),
			name: instance.name,
		}) as Dispatch<MenuResultFor<C>>;
	}

	entryPoint(options: EntryPointInteractionOptions = {}): Promise<DispatchResult> {
		return this.entryPointInSession(options);
	}

	private entryPointInSession(
		options: EntryPointInteractionOptions = {},
		sessionKey?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performStep(this.createEntryPointDispatch(options), sessionKey);
	}

	protected createEntryPointDispatch(options: EntryPointInteractionOptions = {}): Dispatch<DispatchResult> {
		return this.dispatchVia('entryPoint', options, entryPointInteraction);
	}

	async clickButton(
		customId: string,
		options: Omit<ButtonInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
	): Promise<DispatchResult> {
		return this.clickButtonInSession(customId, options);
	}

	private async clickButtonInSession(
		customId: string,
		options: Omit<ButtonInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
		sessionKeyOverride?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performComponentStep(
			'clickButton',
			customId,
			options,
			sessionKeyOverride,
			prepared => this.dispatchClickButton(customId, prepared),
			prepared => this.dispatchClickButton(customId, { ...prepared, allowSyntheticSource: true }),
		);
	}

	protected dispatchClickButton(
		customId: string,
		options: Omit<ButtonInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
	): Dispatch<DispatchResult> {
		return this.dispatchClick('clickButton', customId, options, buttonInteraction);
	}

	/**
	 * Click a Default or Danger Menu Action Item (type 26) inside an Overflow Menu, wherever the source message nests
	 * it: an action row, a section accessory, a container, or a collapsible item. Same source resolution and guards
	 * as {@link clickButton}; Link items are refused because Discord sends no interaction for them.
	 */
	async clickMenuItem(
		customId: string,
		options: Omit<MenuActionItemInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
	): Promise<DispatchResult> {
		return this.clickMenuItemInSession(customId, options);
	}

	private async clickMenuItemInSession(
		customId: string,
		options: Omit<MenuActionItemInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
		sessionKeyOverride?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performComponentStep(
			'clickMenuItem',
			customId,
			options,
			sessionKeyOverride,
			prepared => this.dispatchClickMenuItem(customId, prepared),
			prepared => this.dispatchClickMenuItem(customId, { ...prepared, allowSyntheticSource: true }),
		);
	}

	protected dispatchClickMenuItem(
		customId: string,
		options: Omit<MenuActionItemInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions = {},
	): Dispatch<DispatchResult> {
		return this.dispatchClick('clickMenuItem', customId, options, menuActionItemInteraction);
	}

	/** Shared body of the click verbs: a component interaction that carries no values, only the clicked customId. */
	private dispatchClick(
		verb: Exclude<ComponentVerb, 'selectMenu'>,
		customId: string,
		options: Omit<ButtonInteractionOptions, 'customId' | 'message'> & ComponentSourceOptions,
		build: (options: ButtonInteractionOptions) => ApiInteractionPayload,
	): Dispatch<DispatchResult> {
		const { source, allowSyntheticSource, ...rest } = options;
		const opts: ButtonInteractionOptions = { ...rest, customId };
		return this.dispatchVia(verb, opts, prepared => {
			const message = this.sourceForSyntheticClaim(this.resolveMessageSource(source), customId, {
				implicit: source === undefined,
				allowSynthetic: allowSyntheticSource === true,
			});
			this.assertNoConcurrentImplicitComponentSource(verb, customId, source !== undefined);
			const synthetic = allowSyntheticSource === true && !message;
			if (!message && !synthetic) {
				throw new TypeError(
					`${verb}: no source message resolved for "${customId}". Send the message first, pass source, ` +
						`or pass allowSyntheticSource: true for a ComponentCommand-only dispatch.`,
				);
			}
			if (synthetic && !message) this.assertSyntheticComponentAllowed(verb, customId);
			const hydrated = message?.id
				? this.hydrateSourceMessage(message, { verb, customId }, prepared.user?.id ?? this.defaultUser.id)
				: undefined;
			let messageForInteraction: ApiMessage | undefined;
			if (hydrated) {
				this.requireComponentOnMessage(verb, customId, hydrated, options.allowTamperedInput);
				messageForInteraction = hydrated;
			}
			if (!messageForInteraction && synthetic) this.assertSyntheticComponentAllowed(verb, customId);
			const guildId = prepared.guildId === undefined ? hydrated?.guild_id : prepared.guildId;
			return build({
				...prepared,
				...(guildId !== undefined ? { guildId } : {}),
				...(messageForInteraction ? { message: messageForInteraction } : {}),
			});
		});
	}

	async selectMenu(
		customId: string,
		values: string[],
		options: Omit<SelectMenuInteractionOptions, 'customId' | 'values' | 'message'> & ComponentSourceOptions = {},
	): Promise<DispatchResult> {
		return this.selectMenuInSession(customId, values, options);
	}

	private async selectMenuInSession(
		customId: string,
		values: string[],
		options: Omit<SelectMenuInteractionOptions, 'customId' | 'values' | 'message'> & ComponentSourceOptions = {},
		sessionKeyOverride?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		return this.performComponentStep(
			'selectMenu',
			customId,
			options,
			sessionKeyOverride,
			(prepared, sourceComponent) => {
				this.assertSelectValuesMatchSource(
					customId,
					values,
					sourceComponent,
					options.allowTamperedInput,
					prepared.guildId,
				);
				return this.dispatchSelectMenu(customId, values, prepared);
			},
			// `values` is a positional parameter, not part of the options bag, so a synthetic select has to be
			// handed them explicitly — reading them off `options` silently dispatched an empty selection.
			prepared => this.dispatchSelectMenu(customId, values, { ...prepared, allowSyntheticSource: true }),
		);
	}

	private async performComponentStep<O extends BaseInteractionOptions & ComponentSourceOptions>(
		verb: ComponentVerb,
		customId: string,
		options: O,
		sessionKeyOverride: string | undefined,
		build: (prepared: O & { source: string }, sourceComponent: Record<string, unknown>) => Dispatch<DispatchResult>,
		buildSynthetic: (prepared: O) => Dispatch<DispatchResult>,
	): Promise<DispatchResult> {
		const continuation = this.continuationOptions(options, sessionKeyOverride);
		const preparedOptions = continuation.options;
		const sessionKey = continuation.sessionKey;
		const userId = preparedOptions.user?.id ?? this.defaultUser.id;
		const implicitSource = options.source === undefined;
		const currentSource = implicitSource ? this.resolveCurrentComponentSource(sessionKey, verb, customId) : undefined;
		const currentMessageSource =
			implicitSource && currentSource === undefined ? this.resolveCurrentMessageSource(sessionKey) : undefined;
		const explicitSource = implicitSource ? undefined : this.resolveMessageSource(options.source);
		const resolvedSource = this.sourceForSyntheticClaim(
			currentSource ?? currentMessageSource ?? explicitSource,
			customId,
			{ implicit: implicitSource, allowSynthetic: options.allowSyntheticSource === true },
		);
		if (!resolvedSource) {
			// A panel posted once and clicked forever after has no message in *this* run to resolve against.
			// The caller said so, so the click has no source message — and therefore no component checkpoint to
			// consume and no parked owner to resume. It is still one of this identity's steps: it goes through
			// the session with no resumed owner, so it serializes with the others, commits a step of its own, and
			// joins the actor's causal `restCalls()`. Handing it to the un-sessioned dispatcher instead kept the
			// bound identity but left the click outside that history.
			if (options.allowSyntheticSource === true) {
				return this.performStep(buildSynthetic(preparedOptions), sessionKey);
			}
			throw new TypeError(
				`${verb}: component "${customId}" is not available in the current state for user "${userId}". ` +
					'Await the action that renders it, inspect it with rendered(bot), pass an explicit source, or pass ' +
					'allowSyntheticSource: true when the panel was posted outside this test.',
			);
		}

		const sourceMessage = this.hydrateSourceMessage(resolvedSource, { verb, customId }, userId);
		const sourceComponent = this.requireComponentOnMessage(verb, customId, sourceMessage, options.allowTamperedInput);
		const checkpoint = this.sessions.componentCheckpoint(
			customId,
			resolvedSource.id,
			implicitSource ? sessionKey : undefined,
		);
		const sourceSessionContext = checkpoint ? this.sessions.context(checkpoint.sessionKey) : undefined;
		const sourceChannelId = resolvedSource.channel_id ?? checkpoint?.channelId ?? sourceMessage.channel_id;
		const sourceChannel = sourceChannelId === undefined ? undefined : this._state.channelById(sourceChannelId);
		const sourceGuildId =
			sourceMessage.guild_id ??
			checkpoint?.guildId ??
			sourceSessionContext?.guildId ??
			(sourceChannel === undefined ? (preparedOptions.guildId ?? null) : (sourceChannel.guildId ?? null));
		const prepared = {
			...preparedOptions,
			guildId: sourceGuildId,
			...(sourceChannelId === undefined
				? {}
				: {
						channel: apiChannel({
							id: sourceChannelId,
							guildId: sourceGuildId,
						}),
					}),
			source: resolvedSource.id,
		} as O & { source: string };
		const dispatch = build(prepared, sourceComponent);
		const consumed = this.sessions.consumeComponent(
			customId,
			resolvedSource.id,
			implicitSource ? sessionKey : undefined,
		);
		return this.performStep(dispatch, consumed?.sessionKey ?? sessionKey, consumed?.ownerDispatchId);
	}

	protected dispatchSelectMenu(
		customId: string,
		values: string[],
		options: Omit<SelectMenuInteractionOptions, 'customId' | 'values' | 'message'> & ComponentSourceOptions = {},
	): Dispatch<DispatchResult> {
		const { source, allowSyntheticSource, ...rest } = options;
		const opts: SelectMenuInteractionOptions = { ...rest, customId, values };
		return this.dispatchVia('selectMenu', opts, prepared => {
			const message = this.sourceForSyntheticClaim(this.resolveMessageSource(source), customId, {
				implicit: source === undefined,
				allowSynthetic: allowSyntheticSource === true,
			});
			this.assertNoConcurrentImplicitComponentSource('selectMenu', customId, source !== undefined);
			const synthetic = allowSyntheticSource === true && !message;
			if (!message && !synthetic) {
				throw new TypeError(
					`selectMenu: no source message resolved for "${customId}". Send the message first, pass source, ` +
						`or pass allowSyntheticSource: true for a ComponentCommand-only dispatch.`,
				);
			}
			if (synthetic && !message) this.assertSyntheticComponentAllowed('selectMenu', customId);
			const hydrated = message?.id
				? this.hydrateSourceMessage(message, { verb: 'selectMenu', customId }, prepared.user?.id ?? this.defaultUser.id)
				: undefined;
			const sourceComponent = hydrated
				? this.requireComponentOnMessage('selectMenu', customId, hydrated, options.allowTamperedInput)
				: undefined;
			if (!sourceComponent && synthetic) this.assertSyntheticComponentAllowed('selectMenu', customId);
			if (sourceComponent)
				this.assertSelectValuesMatchSource(
					customId,
					values,
					sourceComponent,
					options.allowTamperedInput,
					prepared.guildId === undefined ? hydrated?.guild_id : prepared.guildId,
				);
			const sourceType = selectTypeForInteraction(numberValue(sourceComponent?.type));
			const preparedWithSourceType = sourceType ? { ...prepared, componentType: sourceType } : prepared;
			const resolved = resolveSelectResolved(this._world, customId, values, preparedWithSourceType);
			const guildId =
				preparedWithSourceType.guildId === undefined ? hydrated?.guild_id : preparedWithSourceType.guildId;
			return selectMenuInteraction({
				...preparedWithSourceType,
				...(guildId !== undefined ? { guildId } : {}),
				...(resolved ? { resolved } : {}),
				...(sourceComponent && hydrated ? { message: hydrated } : {}),
			});
		});
	}

	async submitModal(
		customId: string,
		fields: ModalFields = {},
		extra: ModalSubmitOptions = {},
	): Promise<DispatchResult> {
		return this.submitModalInSession(customId, fields, extra);
	}

	private async submitModalInSession(
		customId: string,
		fields: ModalFields = {},
		extra: ModalSubmitOptions = {},
		sessionKeyOverride?: string,
	): Promise<DispatchResult> {
		this.assertNoResetInProgress('stateful step');
		const continuation = this.continuationOptions(extra, sessionKeyOverride);
		const sessionKey = continuation.sessionKey;
		const userId = continuation.options.user?.id ?? this.defaultUser.id;
		// A ModalCommand whose opener lives outside this run has no checkpoint to consume — the same case
		// allowSyntheticSource names for components. It is still one of this identity's steps, so it goes through
		// the session with no resumed owner (there is no parked opener to resume), which keeps it in the actor's
		// causal `restCalls()` and in its step ordering.
		if (extra.allowSyntheticSource === true && !this.hasStatefulModal(customId, userId, sessionKey)) {
			const synthetic = this.dispatchSubmitModal(customId, fields, {
				...continuation.options,
				allowSyntheticSource: true,
			});
			return this.performStep(synthetic, sessionKey);
		}
		this.assertStatefulModalAvailable(customId, fields, userId, sessionKey);
		const dispatch = this.dispatchSubmitModal(customId, fields, continuation.options);
		const resumedOwnerDispatchId = this.sessions.consumeModal(sessionKey, customId);
		return this.performStep(dispatch, sessionKey, resumedOwnerDispatchId);
	}

	protected dispatchSubmitModal(
		customId: string,
		fields: ModalFields = {},
		extra: ModalSubmitOptions = {},
	): Dispatch<DispatchResult> {
		const { allowSyntheticSource, ...interactionOptions } = extra;
		const opts: ModalSubmitInteractionOptions = { ...interactionOptions, customId, fields };
		return this.dispatchVia('submitModal', opts, prepared => {
			const userId = prepared.user?.id ?? this.defaultUser.id;
			this.assertModalHandleable(customId, userId, allowSyntheticSource === true);
			this.assertModalMatchesDisplayed(customId, fields, userId);
			const definition = this.displayedModals.get(userId)?.pending?.payload.components;
			const resolved = resolveModalSelects(this._world, fields, definition, prepared);
			return modalSubmitInteraction(prepared, definition, resolved);
		});
	}

	say(content: string, options: DispatchMessageOptions = {}): Dispatch<SayResult> {
		this.assertOpen('say');
		const author = options.user ?? this.defaultUser;
		const dm = options.guildId === null;
		const guildId = dm ? undefined : (options.guildId ?? options.channel?.guild_id ?? TEST_GUILD_ID);
		const member = apiMember({ user: author, ...(options.member ? memberOptionsFrom(options.member) : {}) });
		const { user: _user, ...gatewayMember } = member;
		const raw = {
			...apiMessage({
				author,
				content,
				channelId: options.channel?.id ?? TEST_CHANNEL_ID,
				...(guildId ? { guildId } : {}),
			}),
			...(dm ? {} : { member: gatewayMember }),
		};

		const dispatchId = nextDispatchId();
		return this.track(
			new Dispatch({
				rest: this.rest,
				client: this.client,
				userId: author.id,
				executor: async () => {
					await dispatchStore.run(
						{ dispatchId, componentCommandExecuted: false, collectorMatched: false, modalMatched: false },
						() => this.client.handleCommand.message(raw as Parameters<HandleCommand['message']>[0], -1),
					);
					const actions = this.rest.actions.filter(action => action.dispatchId === dispatchId);
					const parts = actions.filter(isOutgoingMessagePost).map(action => this.outgoingMessagePart(action));
					return this.messageParts(actions, parts);
				},
				modalWaiter: (id, ownerDispatchId) => this.onModalRegistered(id, ownerDispatchId),
				dispatchId,
			}),
		);
	}

	/**
	 * Resolve the actor's seeded membership, and refuse a guild the world contradicts.
	 *
	 * `WorldData.members` already records which guild a member belongs to, so a caller-supplied `guildId` is a
	 * restatement — and nothing used to check it, so an actor pinned to a guild its member is not in still
	 * dispatched and resolved against the wrong guild. Derives from `user` as well as `member`, since both name
	 * the same person.
	 */
	private actorMembership(
		options: ActorOptions,
		user: ApiUser | undefined,
	): { guildId: string; member: ApiMember } | undefined {
		if (!user) return undefined;
		const memberships = this._world?.members.filter(candidate => candidate.member.user.id === user.id) ?? [];
		if (typeof options.guildId !== 'string') {
			if (memberships.length <= 1) return memberships[0];
			throw new TypeError(
				`actor: user "${user.id}" is a member of ${memberships.length} guilds ` +
					`(${memberships.map(candidate => candidate.guildId).join(', ')}). Pass guildId to choose one.`,
			);
		}
		const match = memberships.find(candidate => candidate.guildId === options.guildId);
		if (match || !memberships.length) return match;
		throw new TypeError(
			`actor: user "${user.id}" is not a member of guild "${options.guildId}". ` +
				`Seeded in: ${memberships.map(candidate => candidate.guildId).join(', ')}. ` +
				'Drop guildId to use the seeded guild, or register the member in the guild you meant.',
		);
	}

	/**
	 * Resolve the channel an actor dispatches in when the caller names none.
	 *
	 * Same rule as the guild: derive it when the world leaves no choice, refuse to guess when it does. A guild
	 * routinely holds several channels, so picking the first match would bind the actor by seeding order —
	 * silently, and differently the moment a channel is added above it. Threads are not candidates; they have
	 * their own registrar and are never "the guild's channel".
	 */
	private actorChannel(options: ActorOptions, guildId: string | undefined): ApiChannel | undefined {
		if (options.channel) return options.channel;
		if (guildId === undefined) return undefined;
		const candidates =
			this._world?.channels.filter(candidate => candidate.guild_id === guildId && !candidate.thread_metadata) ?? [];
		if (candidates.length <= 1) return candidates[0];
		throw new TypeError(
			`actor: guild "${guildId}" has ${candidates.length} channels ` +
				`(${candidates.map(candidate => candidate.id).join(', ')}). Pass channel to choose the one this actor uses.`,
		);
	}

	/**
	 * Seed more of the world against a running bot.
	 *
	 * `createMockBot` clones the built world once, so every registrar was effectively frozen at that point and a
	 * scenario that grows — a member joins, a channel appears — had no way to say so. This hands the same
	 * `WorldBuilder` back, writes only what the callback added into the client cache, and reindexes the derived
	 * lookups. One method rather than a mirror of all eighteen registrars.
	 *
	 * Only the additions are written: re-seeding the whole world would resurrect anything the mock has since
	 * removed through REST.
	 */
	async seed(register: (world: WorldBuilder) => void): Promise<void> {
		this.assertOpen('seed');
		if (!this._world) {
			throw new TypeError(
				'seed: this bot was built without a world. Pass world: mockWorld() to createMockBot to seed one.',
			);
		}
		const before = new Map(
			Object.entries(this._world).map(([key, value]) => [key, Array.isArray(value) ? value.length : 0]),
		);
		register(new WorldBuilder(this._world, this.client.botId));
		const added = Object.fromEntries(
			Object.entries(this._world).map(([key, value]) => [
				key,
				Array.isArray(value) ? value.slice(before.get(key) ?? 0) : value,
			]),
		) as WorldData;
		// Same guard createMockBot runs on the initial world: seeding a method-carrying mock* fixture would
		// otherwise write it straight into the cache, where nothing ever complains. Validate only — the delta
		// itself stays live so the registrars' return values keep pointing at what the bot reads.
		cloneWorld(added, 'seed');
		await seedWorld(asUsingClient(this.client), added);
		this._state.indexWorld();
	}

	/**
	 * Bind one identity — user, guild, channel, locale, permissions, roles, context — to every action it takes.
	 *
	 * By default the identity gets a *session*: its actions are serialized, each one resolves at the first real
	 * user-input checkpoint rather than at handler completion, implicit component/modal sources are resolved from
	 * the current step, and `restCalls` is that identity's causal history.
	 *
	 * `session: false` returns a {@link Dispatcher} instead: the same identity and the same verbs, but each verb
	 * hands back the un-started {@link Dispatch} so the test drives it — `until()` for a REST gate, `submitModal()`
	 * / `timeoutModal()` to drive a modal from its opener, or several actions for one user in flight at once.
	 */
	actor(options: ActorOptions & { session: false }): Dispatcher;
	/**
	 * A non-literal `session` cannot pick a side, so it returns both and the caller narrows. Without this
	 * overload a `boolean` silently fell through to `Actor`, and the mistake only surfaced further down the
	 * chain — `Dispatch` methods missing from a `Promise` — pointing at the chain rather than at the flag.
	 */
	actor(options: ActorOptions & { session: boolean }): Actor | Dispatcher;
	actor(options: ActorOptions): Actor;
	actor(options: ActorOptions): Actor | Dispatcher {
		const user = options.user ?? options.member?.user;
		const entry = this.actorMembership(options, user);
		const guildId = options.guildId ?? entry?.guildId ?? options.channel?.guild_id ?? TEST_GUILD_ID;
		if (typeof guildId === 'string' && options.channel?.guild_id && options.channel.guild_id !== guildId) {
			throw new TypeError(
				`actor: channel "${options.channel.id}" belongs to guild "${options.channel.guild_id}", not "${guildId}".`,
			);
		}
		const channel = this.actorChannel(options, entry?.guildId);
		// Identity every verb inherits. allowSyntheticSource is deliberately NOT here: it is a component
		// concern, and spreading it into a slash options bag would put an unknown key on the payload.
		const base = {
			user,
			guildId,
			channel,
			...(options.locale === undefined ? {} : { locale: options.locale }),
			...(options.guildLocale === undefined ? {} : { guildLocale: options.guildLocale }),
			...(options.memberPermissions === undefined ? {} : { memberPermissions: options.memberPermissions }),
			...(options.memberRoles === undefined ? {} : { memberRoles: options.memberRoles }),
			...(options.context === undefined ? {} : { context: options.context }),
		};
		// Component and modal verbs additionally inherit the synthetic opt-in; the rest must not, because
		// spreading it into a slash options bag would put an unknown key on the interaction payload.
		const inputBase =
			options.allowSyntheticSource === undefined
				? base
				: { ...base, allowSyntheticSource: options.allowSyntheticSource };
		const mergeEventPayload = (payload: object | readonly unknown[] = {}): object | readonly unknown[] => {
			if (Array.isArray(payload)) return payload;
			return {
				...(guildId ? { guild_id: guildId } : {}),
				...(user ? { user } : {}),
				...(payload as Record<string, unknown>),
			};
		};
		if (options.session === false) {
			const dispatcher: Dispatcher = {
				slash: ((
					commandOrOptions: SlashCommandClass | ChatInputInteractionOptions,
					classOptions?: SlashClassOptions<SlashCommandClass>,
				) =>
					typeof commandOrOptions === 'function'
						? this.createSlashDispatch(commandOrOptions, { ...base, ...classOptions })
						: this.createSlashDispatch({ ...base, ...commandOrOptions })) as Dispatcher['slash'],
				autocomplete: options => this.autocomplete({ ...base, ...options }),
				userMenu: options => this.createUserMenuDispatch({ ...base, ...options }),
				messageMenu: options => this.createMessageMenuDispatch({ ...base, ...options }),
				menu: ((command: MenuCommandClass, options?: MenuOptions<MenuCommandClass>) =>
					this.createMenuDispatch(command, {
						...base,
						...options,
					} as MenuOptions<MenuCommandClass>)) as Dispatcher['menu'],
				entryPoint: options => this.createEntryPointDispatch({ ...base, ...options }),
				submitModal: (customId, fields = {}, options = {}) =>
					this.dispatchSubmitModal(customId, fields, { ...inputBase, ...options }),
				clickButton: (customId, options = {}) => this.dispatchClickButton(customId, { ...inputBase, ...options }),
				clickMenuItem: (customId, options = {}) => this.dispatchClickMenuItem(customId, { ...inputBase, ...options }),
				selectMenu: (customId, values, options = {}) =>
					this.dispatchSelectMenu(customId, values, { ...inputBase, ...options }),
				say: (content, options = {}) => this.say(content, { ...base, ...options }),
				emit: (name: string, payload: object | readonly unknown[] = {}, options?: EmitEventOptions) =>
					this.emit(name, mergeEventPayload(payload), options),
			};
			return dispatcher;
		}
		const actorUserId = user?.id ?? this.defaultUser.id;
		const sessionKey = `actor:${++this.actorSessionSequence}:user:${actorUserId}`;
		const sessions = this.sessions;
		const restCalls = ((matcher?: RouteMatcher) =>
			matcher
				? this.snapshotRestCalls(sessions.ownedActions(sessionKey), matcher)
				: this.snapshotRestCalls(sessions.ownedActions(sessionKey))) as RestCalls;

		const actor: Actor = {
			restCalls,
			requireRestCall: matcher => firstRestCall(restCalls, matcher),
			slash: (
				commandOrOptions: SlashCommandClass | ChatInputInteractionOptions,
				classOptions?: SlashClassOptions<SlashCommandClass>,
			) =>
				typeof commandOrOptions === 'function'
					? this.slashInSession(commandOrOptions, { ...base, ...classOptions }, sessionKey)
					: this.slashInSession({ ...base, ...commandOrOptions }, undefined, sessionKey),
			autocomplete: options => this.autocomplete({ ...base, ...options }),
			userMenu: options => this.userMenuInSession({ ...base, ...options }, sessionKey),
			messageMenu: options => this.messageMenuInSession({ ...base, ...options }, sessionKey),
			menu: (command, options) =>
				this.menuInSession(command, { ...base, ...options } as MenuOptions<typeof command>, sessionKey),
			entryPoint: options => this.entryPointInSession({ ...base, ...options }, sessionKey),
			submitModal: (customId, fields, options = {}) =>
				this.submitModalInSession(customId, fields, { ...inputBase, ...options }, sessionKey),
			clickButton: (customId, options = {}) =>
				this.clickButtonInSession(customId, { ...inputBase, ...options }, sessionKey),
			clickMenuItem: (customId, options = {}) =>
				this.clickMenuItemInSession(customId, { ...inputBase, ...options }, sessionKey),
			selectMenu: (customId, values, options = {}) =>
				this.selectMenuInSession(customId, values, { ...inputBase, ...options }, sessionKey),
			say: (content, options = {}) => this.say(content, { ...base, ...options }),
			emit: (name: string, payload: object | readonly unknown[] = {}, options?: EmitEventOptions) =>
				this.emit(name, mergeEventPayload(payload), options),
		};
		registerRenderedSource(actor, () => sessions.latestActions(sessionKey));
		return actor;
	}

	emit<TName extends GatewayDispatchPayload['t']>(
		name: TName,
		payload?: Partial<Extract<GatewayDispatchPayload, { t: TName }>['d']>,
		options?: EmitEventOptions,
	): Dispatch<EventDispatchResult>;
	emit(name: string, payload?: object | readonly unknown[], options?: EmitEventOptions): Dispatch<EventDispatchResult>;
	emit(
		name: string,
		payload: object | readonly unknown[] = {},
		options: EmitEventOptions = {},
	): Dispatch<EventDispatchResult> {
		const gatewayName = normalizeGatewayEventName(name);
		if (gatewayName) {
			if (Array.isArray(payload)) {
				throw new TypeError('emit: gateway events require an object payload, not positional arguments.');
			}
			return this.emitGatewayEvent(gatewayName as GatewayDispatchPayload['t'], payload, options);
		}
		return this.emitCustom(name, payload, options);
	}

	protected emitGatewayEvent(
		name: GatewayDispatchPayload['t'],
		payload: object,
		{ updateCache = true, allowNoHandler = false }: EmitEventOptions,
	): Dispatch<EventDispatchResult> {
		this.assertOpen('emit');
		const d = payload as Record<string, unknown>;
		const dispatchId = nextDispatchId();
		return this.track(
			new Dispatch<EventDispatchResult>({
				kind: name,
				rest: this.rest,
				client: this.client,
				executor: async () => {
					// Guard BEFORE mutating the world, so a rejected emit is a true no-op (no dirtied world state,
					// and seyfert's cache — updated later inside runEvent — stays consistent with the world).
					const prepared = this.prepareGatewayEventPayload(name, d);
					const handlerRan = this.eventHandlerRan(name);
					if (!handlerRan && !allowNoHandler) {
						throw new Error(
							`emit: no handler ran for "${name}". Register an Event via events:[...], or pass ` +
								`{ allowNoHandler: true } if you are emitting only to seed world state. ` +
								`Registered events: ${this.registeredEvents().join(', ') || '(none)'}.`,
						);
					}
					// allowNoHandler is for seeding world state via the bridge; a name that is neither handled nor a
					// bridged world event does literally nothing — almost always a mis-cased/typo'd gateway name.
					if (!handlerRan && allowNoHandler && !WORLD_EVENT_NAMES.includes(name)) {
						throw new Error(
							`emit: "${name}" had no effect — no handler ran and it is not a world-bridge event. ` +
								`Check the gateway name is UPPER_SNAKE_CASE (e.g. 'GUILD_MEMBER_ADD'). ` +
								`Bridged events: ${[...WORLD_EVENT_NAMES].join(', ')}.`,
						);
					}
					// The guard above only covers "nothing happened at all". When a handler DOES run, an event with
					// no mutator still leaves the world untouched — the handler fires, the bridge silently skips,
					// and `world.query.ban(...)` afterwards reads as "not banned" rather than "not modelled". Say
					// so once per name. Not an error: emitting an unbridged event to exercise its handler is a
					// legitimate thing to do, which is exactly what `updateCache: false` states explicitly.
					if (updateCache && handlerRan && !WORLD_EVENT_NAMES.includes(name) && !this.warnedUnbridged.has(name)) {
						this.warnedUnbridged.add(name);
						console.warn(
							`[@slipher/testing] emit("${name}"): the handler ran, but this event has no world bridge, so ` +
								'world state is unchanged — a later world query will read as "absent", not "not modelled". ' +
								'Seed the state through REST (or the world builder) if you need to assert on it, or pass ' +
								'{ updateCache: false } to say the world is deliberately not involved. ' +
								`Bridged events: ${[...WORLD_EVENT_NAMES].join(', ')}.`,
						);
					}
					if (updateCache) this.applyWorldEvent(name, prepared);
					const ctx: DispatchContext = {
						dispatchId,
						componentCommandExecuted: false,
						collectorMatched: false,
						modalMatched: false,
					};
					await dispatchStore.run(ctx, () =>
						this.client.events.runEvent(
							name as Parameters<Client['events']['runEvent']>[0],
							this.client,
							prepared,
							-1,
							updateCache,
						),
					);
					if (ctx.error !== undefined && this.onCommandError === 'throw') throw ctx.error;
					const actions = this.rest.actions.filter(action => action.dispatchId === dispatchId);
					const parts = actions.filter(isOutgoingMessagePost).map(action => this.outgoingMessagePart(action));
					const result = this.messageParts(actions, parts);
					return ctx.error === undefined ? result : { ...result, error: ctx.error };
				},
				dispatchId,
			}),
		);
	}

	protected emitCustom(
		name: string,
		payload: object | readonly unknown[] = {},
		{ allowNoHandler = false }: EmitEventOptions = {},
	): Dispatch<EventDispatchResult> {
		this.assertOpen('emit');
		const dispatchId = nextDispatchId();
		return this.track(
			new Dispatch<EventDispatchResult>({
				kind: name,
				rest: this.rest,
				client: this.client,
				executor: async () => {
					const handlerRan = this.eventHandlerRan(name);
					if (!handlerRan && !allowNoHandler) {
						throw new Error(
							`emit: no custom handler ran for "${name}". Register a custom Event or plugin listener, ` +
								`or pass { allowNoHandler: true } if no-op emission is intentional. ` +
								`Registered events: ${this.registeredEvents().join(', ') || '(none)'}.`,
						);
					}
					const ctx: DispatchContext = {
						dispatchId,
						componentCommandExecuted: false,
						collectorMatched: false,
						modalMatched: false,
					};
					const args = Array.isArray(payload) ? [...payload] : [payload];
					const events = this.client.events as typeof this.client.events & {
						runCustom(name: string, ...args: unknown[]): Promise<void>;
					};
					await dispatchStore.run(ctx, () => events.runCustom(name, ...args));
					if (ctx.error !== undefined && this.onCommandError === 'throw') throw ctx.error;
					const actions = this.rest.actions.filter(action => action.dispatchId === dispatchId);
					const parts = actions.filter(isOutgoingMessagePost).map(action => this.outgoingMessagePart(action));
					const result = this.messageParts(actions, parts);
					return ctx.error === undefined ? result : { ...result, error: ctx.error };
				},
				dispatchId,
			}),
		);
	}

	protected applyWorldEvent(name: string, d: Record<string, unknown>): void {
		try {
			applyWorldEvent(this._state, name, d);
		} catch (error) {
			// The world bridge reuses the write path the REST routes use, so it inherits their payload guards. That
			// guard speaks Discord REST — but no request was made here, and a Discord REST error would name a status
			// and a route that never existed. Say what actually happened instead, and keep the REST error model to
			// REST: `MockApiHandler.request` is the only place a Discord error is built.
			if (!(error instanceof MockApiError)) throw error;
			throw new TypeError(
				`emit("${name}"): the payload was rejected by the same guard the REST route applies — ` +
					`${error.message}. Fix the payload, or pass { updateCache: false } to emit without writing to the world.`,
			);
		}
	}

	/**
	 * The gateway event names with a registered handler (`Event` from `events:[...]`), keyed UPPER_SNAKE_CASE the
	 * way the gateway delivers them. Use it to assert wiring, or to debug an `emit` that found no handler.
	 */
	registeredEvents(): string[] {
		const names = new Set(Object.keys(eventsInternals(this.client).values));
		for (const name of pluginEventNames(this.client)) names.add(name);
		return [...names];
	}

	/** Whether emitting `name` now would reach a handler: a live (not once-fired) Event, or a plugin listener. */
	protected eventHandlerRan(name: string): boolean {
		const events = eventsInternals(this.client);
		const event = events.values[name];
		if (event && !(event.data.once && event.fired)) return true;
		return events.getPluginListeners(name).length > 0 || events.getPluginAnyListeners().length > 0;
	}

	private clearInputRuntime(): void {
		this.client.components.modals.clear();
		for (const messageId of this.client.components.values.keys()) this.client.components.clearValue(messageId);
		this.client.components.values.clear();
		this.modalWaiters.clear();
		this.modalOwners.clear();
		this.completedModalOwners.clear();
		this.displayedModals.clear();
		this.modalRenderCapturedDispatches.clear();
		this.sessions.reset();
	}

	/**
	 * Clear recorded REST traffic and transient per-dispatch handler state between phases of a test.
	 *
	 * Clears: recorded actions, pending/in-flight REST, custom interceptors, the dispatch list, the client-side
	 * modal/collector runtime registries (so a stale modal/collector can't match a later dispatch), the modal
	 * waiters, and the last-interaction message pointer (so a source-less `clickButton` after reset doesn't
	 * resolve to a pre-reset message).
	 *
	 * Does NOT clear: the seeded WORLD (guilds/channels/messages/members and the bans/reactions/voice/pin state),
	 * the registered commands/components/events, or seyfert's cache. `reset()` is "new REST traffic, same bot and
	 * world" — for a truly clean slate (fresh world + cache), create a new bot with `createMockBot(...)`. Await it:
	 * active modal/component waits take their natural null branch before the state is cleared.
	 */
	async reset(): Promise<void> {
		this.assertOpen('reset');
		this.beginReset();
		try {
			const pendingInputError = await this.finishPendingInputs();
			const stillRunning = this.dispatches.filter(dispatch => dispatch.started && !dispatch.isCompleted);
			if (stillRunning.length > 0) {
				if (pendingInputError !== undefined) throw pendingInputError;
				const ids = stillRunning.map(dispatch => dispatch.dispatchId ?? '(unknown)').join(', ');
				throw new TypeError(
					`reset: cannot clear state while non-input dispatches are still running (${ids}). ` +
						'Await those dispatches before resetting the bot.',
				);
			}
			this.rest.clearActions();
			this.rest.releasePending();
			this.rest.resetInterceptors();
			this.dispatches.length = 0;
			this.clearInputRuntime();
			this.unregisteredMemberWarnings.clear();
			this.lastInteractionMessage = undefined;
			if (pendingInputError !== undefined) throw pendingInputError;
		} finally {
			endInputShutdown(this.client);
			this.endReset();
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.assertNoResetInProgress('close');
		this.assertNoActiveStatefulStep('close');
		this.closed = true;
		const unstarted = this.dispatches.filter(dispatch => !dispatch.started);
		if (unstarted.length) {
			console.warn(`[@slipher/testing] ${unstarted.length} dispatch(es) were created but never awaited or stepped.`);
		}
		// Resolve live user-input waits through their natural null branch while every dependency is still alive.
		// The hook stays in shutdown mode, so a modal/collector chained by that branch is cancelled immediately.
		const pendingInputError = await this.finishPendingInputs();
		const stillRunning = this.dispatches.filter(dispatch => dispatch.started && !dispatch.isCompleted);
		if (stillRunning.length > 0) {
			endInputShutdown(this.client);
			this.closed = false;
			if (pendingInputError !== undefined) throw pendingInputError;
			const ids = stillRunning.map(dispatch => dispatch.dispatchId ?? '(unknown)').join(', ');
			throw new TypeError(
				`close: cannot close while non-input dispatches are still running (${ids}). ` +
					'Await those dispatches before closing the bot.',
			);
		}
		this.clearInputRuntime();
		this.rest.releasePending();
		// client.close() is seyfert's plugin lifecycle close: it awaits in-flight setup and runs each plugin's
		// teardown. Plugin teardown is therefore driven here symmetrically with the setup run at construction.
		await this.client.close();
		if (pendingInputError !== undefined) throw pendingInputError;
	}

	private async finishPendingInputs(): Promise<unknown | undefined> {
		const completions = new Map<number, Promise<unknown>>();
		for (const dispatch of this.dispatches) {
			if (dispatch.dispatchId === undefined || !dispatch.started || dispatch.isCompleted) continue;
			const completion = dispatch.completionForSession();
			if (completion) completions.set(dispatch.dispatchId, completion);
		}
		const owners = beginInputShutdown(this.client);
		const ownerCompletions = [...owners].flatMap(ownerDispatchId => {
			const completion = completions.get(ownerDispatchId);
			return completion ? [completion] : [];
		});
		const settled =
			ownerCompletions.length === 0
				? []
				: await new Promise<PromiseSettledResult<unknown>[] | undefined>(resolve => {
						const timer = realSetTimeout(() => resolve(undefined), INPUT_SHUTDOWN_GRACE_MS);
						void Promise.allSettled(ownerCompletions).then(results => {
							realClearTimeout(timer);
							resolve(results);
						});
					});
		const pendingSessionError = this.sessions.takePendingError();
		if (pendingSessionError !== undefined) return pendingSessionError;
		return settled?.find((result): result is PromiseRejectedResult => result.status === 'rejected')?.reason;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
