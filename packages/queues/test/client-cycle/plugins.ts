import { definePlugins } from 'seyfert';
import { persistent, queues } from '../../src';
import { DigestProcessor, ReminderProcessor } from './processors';

export default definePlugins(
	queues({
		driver: persistent({ connection: { host: '127.0.0.1', port: 6379 } }),
		processors: [ReminderProcessor, DigestProcessor],
	}),
);
