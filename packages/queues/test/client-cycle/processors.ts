import type { UsingClient } from 'seyfert';
import { Process, Processor, type QueueJob } from '../../src';

@Processor('reminders')
export class ReminderProcessor {
	@Process()
	async handle(job: QueueJob<{ userId: string }>, client: UsingClient) {
		client.logger.info(job.data.userId);
	}
}

@Processor('digests')
export class DigestProcessor {
	@Process()
	async handle(_job: QueueJob<unknown>, client: UsingClient) {
		void client;
	}
}
