import { ExportQueue } from '../src/exportQueue';

function waitFor(condition: () => boolean, timeoutMs = 500): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for export queue'));
      }
    }, 5);
  });
}

describe('ExportQueue', () => {
  it('runs exports serially and notifies the original chat', async () => {
    const calls: string[] = [];
    const gateway = {
      parse: jest.fn(),
      sendText: jest.fn(async (chatId: string, text: string) => {
        calls.push(`${chatId}:${text}`);
      }),
    };

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstCall = true;
    const exportService = {
      export: jest.fn(async (req: { ownerId: string; sql: string }) => {
        if (firstCall) {
          firstCall = false;
          await firstGate;
        }
        return {
          ok: true,
          url: `https://files.example/${req.ownerId}.csv`,
          fileName: 'report.csv',
          relativePath: 'report.csv',
          rowCount: 2,
          columns: ['customer_id', 'revenue'],
          truncated: false,
          bytes: 42,
          expiresAt: '2026-11-28T00:00:00Z',
        };
      }),
    };

    const queue = new ExportQueue(exportService as any, gateway as any, { rootDir: '/tmp', baseUrl: 'https://files.example', ttlHours: 24 });

    const first = queue.enqueue({ ownerId: 'david', chatId: 'chat-a', sql: 'SELECT 1', question: 'First' });
    const second = queue.enqueue({ ownerId: 'david', chatId: 'chat-b', sql: 'SELECT 2', question: 'Second' });

    expect(first.position).toBe(1);
    expect(second.position).toBe(2);
    expect(exportService.export).toHaveBeenCalledTimes(1);

    releaseFirst();
    await waitFor(() => exportService.export.mock.calls.length === 2 && calls.length === 2);

    expect(exportService.export).toHaveBeenCalledTimes(2);
    expect(calls[0]).toContain('chat-a');
    expect(calls[0]).toContain('https://files.example/david.csv');
    expect(calls[1]).toContain('chat-b');
  });

  it('sends a failure notification for timeout jobs', async () => {
    const gateway = {
      parse: jest.fn(),
      sendText: jest.fn(async () => undefined),
    };
    const exportService = {
      export: jest.fn(async () => ({ ok: false, code: 'TIMEOUT', error: 'timed out' })),
    };
    const queue = new ExportQueue(exportService as any, gateway as any, null);

    queue.enqueue({ ownerId: 'david', chatId: 'chat-a', sql: 'SELECT 1', question: 'Slow report' });

    await waitFor(() => gateway.sendText.mock.calls.length === 1);
    expect(gateway.sendText).toHaveBeenCalledWith(
      'chat-a',
      expect.stringContaining('timed out'),
    );
  });
});
