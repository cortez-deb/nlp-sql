import type {
  CsvExportService,
  ExportConfig,
  ExportResult,
} from 'nlsql';
import type { GatewayAdapter } from './gateway';

export interface ExportQueueJob {
  id: string;
  ownerId: string;
  chatId: string;
  sql: string;
  question: string;
}

interface QueuedJob extends ExportQueueJob {
  enqueuedAt: number;
}

export interface ExportQueueStatus {
  id: string;
  position: number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class ExportQueue {
  private readonly queue: QueuedJob[] = [];
  private running = false;
  private sequence = 0;

  constructor(
    private readonly exportService: CsvExportService,
    private readonly gateway: GatewayAdapter,
    private readonly exportConfig: ExportConfig | null,
    private readonly logger?: any,
  ) {}

  enqueue(job: Omit<ExportQueueJob, 'id'>): ExportQueueStatus {
    const id = `export-${Date.now().toString(36)}-${(++this.sequence).toString(36)}`;
    const queued: QueuedJob = { ...job, id, enqueuedAt: Date.now() };
    const position = this.running ? this.queue.length + 2 : 1;
    this.queue.push(queued);
    void this.drain();

    return { id, position };
  }

  get pendingCount(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        await this.process(job);
      }
    } finally {
      this.running = false;
    }

    // A job may have arrived between the while check and running=false.
    if (this.queue.length > 0) void this.drain();
  }

  private async process(job: QueuedJob): Promise<void> {
    try {
      const result: ExportResult = await this.exportService.export({
        ownerId: job.ownerId,
        sql: job.sql,
        question: job.question,
      });

      if (!result.ok) {
        const message = result.code === 'EMPTY'
          ? 'Your CSV export finished with no rows.'
          : result.code === 'REJECTED'
            ? "I couldn't export that query because it was rejected for safety reasons."
            : result.code === 'TIMEOUT'
              ? 'Your CSV export timed out. Please narrow the date range or add a filter.'
              : 'Your CSV export failed while processing.';
        await this.gateway.sendText(job.chatId, `Export job ${job.id} failed. ${message}`);
        this.logger?.warn(
          { jobId: job.id, code: result.code },
          'Background CSV export failed',
        );
        return;
      }

      const ttlHours = this.exportConfig?.ttlHours ?? 24;
      let reply = `Your CSV export is ready: ${result.rowCount} rows, ${result.columns.length} columns, ${formatBytes(result.bytes)}.\n${result.url}\nLink valid for ${ttlHours}h.`;

      if (result.truncatedReason === 'rows') {
        reply += `\nLimited to the first ${this.exportConfig?.maxRows ?? 100000} rows.`;
      } else if (result.truncatedReason === 'bytes') {
        const maxMb = Math.round((this.exportConfig?.maxBytes ?? 50 * 1024 * 1024) / (1024 * 1024));
        reply += `\nLimited to ${maxMb} MB.`;
      }

      await this.gateway.sendText(job.chatId, reply);
      this.logger?.info(
        { jobId: job.id, rowCount: result.rowCount, bytes: result.bytes },
        'Background CSV export completed',
      );
    } catch (err) {
      this.logger?.error(
        { jobId: job.id, error: err instanceof Error ? err.name : 'Error' },
        'Background CSV export threw',
      );
      await this.gateway.sendText(
        job.chatId,
        `Export job ${job.id} failed unexpectedly. Please try again.`,
      ).catch(() => undefined);
    }
  }
}
