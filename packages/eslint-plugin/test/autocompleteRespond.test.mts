import { ESLintUtils } from '@typescript-eslint/utils';
import autocompleteRespondFactory from '../src/rules/autocompleteRespond';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/autocomplete-respond');
const rule = autocompleteRespondFactory(createRule);

createTester().run('autocomplete-respond', rule, {
	valid: [
		// `.respond()` on AutocompleteInteraction and `.reply()` on ChatInputCommandInteraction are valid.
		`import { InteractionResponseType, type AutocompleteInteraction, type ChatInputCommandInteraction } from 'seyfert';
const f = (a: AutocompleteInteraction, c: ChatInputCommandInteraction) => {
	a.respond([]);
	a['reply']([]);
	c.reply({ type: InteractionResponseType.LaunchActivity });
};`,
		// Soundness: a local same-named class look-alike must NOT be flagged.
		`class AutocompleteInteraction {
	reply(..._args: unknown[]) {}
}
const f = (i: AutocompleteInteraction) => {
	i.reply([]);
};`,
	],
	invalid: [
		{
			// Contextually typed AutocompleteInteraction in `createStringOption`.
			code: `import { createStringOption } from 'seyfert';
createStringOption({
	description: 'x',
	autocomplete(i) {
		i.reply([]);
	},
});`,
			errors: [{ messageId: 'useRespond' }],
		},
		{
			// Explicit annotation and subclass of AutocompleteInteraction.
			code: `import { AutocompleteInteraction } from 'seyfert';
class MyAuto extends AutocompleteInteraction {}
const f = (i: MyAuto) => {
	i.reply([]);
};`,
			errors: [{ messageId: 'useRespond' }],
		},
	],
});
