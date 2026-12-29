import type { CloseResult, CloseTarget, RecoveryBatch, RestoreResult, TabRecord } from './types';

export interface RecoveryGateway {
  list(): Promise<TabRecord[]>;
  get(id: number): Promise<TabRecord>;
  remove(ids: number[]): Promise<Map<number, string>>;
  reopen(tab: TabRecord, windowId: number): Promise<number>;
  load(): Promise<RecoveryBatch[]>;
  save(batches: RecoveryBatch[]): Promise<void>;
}

const PREFLIGHT_SIZE = 64;
const CLOSE_BATCH_SIZE = 8;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
export const canReopen = (status: string): boolean => status === 'closed' || status === 'uncertain';
export class RecoveryService {
  constructor(private gateway: RecoveryGateway) {}

  async reconcile(): Promise<void> {
    const batches = await this.gateway.load();
    if (!batches.some(batch => batch.entries.some(entry => entry.status === 'pending' || entry.status === 'reopening'))) return;
    const liveKeys = new Set((await this.gateway.list()).map(tab => tab.key));
    for (const entry of batches.flatMap(batch => batch.entries)) {
      if (entry.status === 'pending') {
        entry.status = liveKeys.has(entry.tab.key) ? 'failed' : 'uncertain';
        entry.error = entry.status === 'failed' ? 'Close was interrupted; the original tab is still open.' : 'Close was interrupted. Check whether this URL is already open before reopening.';
      } else if (entry.status === 'reopening') {
        entry.status = 'reopen-uncertain';
        entry.error = 'Reopening was interrupted; this URL may already be open. Check your tabs before opening it manually.';
      }
    }
    await this.gateway.save(batches);
  }

  async close(targets: CloseTarget[], includePinned: boolean, includeAudible: boolean): Promise<CloseResult> {
    const result: CloseResult = { closed: 0, skipped: 0, failed: 0, interrupted: false };
    const candidates: TabRecord[] = [];
    const canClose = (tab: TabRecord, target: CloseTarget) => tab.key === target.key && tab.url === target.url && (!tab.pinned || includePinned) && (!tab.audible || includeAudible);
    const unique = [...new Map(targets.map(target => [target.id, target])).values()];
    for (let i = 0; i < unique.length; i += PREFLIGHT_SIZE) {
      const group = unique.slice(i, i + PREFLIGHT_SIZE);
      const records = await Promise.allSettled(group.map(target => this.gateway.get(target.id)));
      records.forEach((record, index) => {
        if (record.status === 'fulfilled' && canClose(record.value, group[index])) candidates.push(record.value);
        else result.skipped++;
      });
    }
    if (!candidates.length) return result;
    const batches = await this.gateway.load();
    const batch: RecoveryBatch = {
      id: crypto.randomUUID(), createdAt: Date.now(),
      entries: candidates.sort((a, b) => a.windowId - b.windowId || a.index - b.index).map(({ favIconUrl, ...tab }) => ({ tab, status: 'pending' })),
    };
    batches.unshift(batch);
    batches.splice(20);
    await this.gateway.save(batches);
    // Check that progress can be persisted after one removal before increasing
    // concurrency. Only the current group can be ambiguous after a crash.
    for (let start = 0; start < batch.entries.length;) {
      const group = batch.entries.slice(start, start + (start === 0 ? 1 : CLOSE_BATCH_SIZE));
      await Promise.all(group.map(async entry => {
        try {
          const live = await this.gateway.get(entry.tab.id);
          if (!canClose(live, entry.tab)) {
            entry.status = 'failed'; entry.error = 'Tab changed after the preview; it was kept open.'; result.skipped++;
          }
        } catch (error) { entry.status = 'failed'; entry.error = errorText(error); result.failed++; }
      }));
      const ready = group.filter(entry => entry.status === 'pending');
      if (ready.length) {
        const failures = await this.gateway.remove(ready.map(entry => entry.tab.id));
        for (const entry of ready) {
          const error = failures.get(entry.tab.id);
          if (error !== undefined) {
            entry.status = 'failed'; entry.error = error; result.failed++;
          } else {
            entry.status = 'closed'; result.closed++;
          }
        }
      }
      start += group.length;
      try { await this.gateway.save(batches); }
      catch { result.interrupted = true; break; }
    }
    return result;
  }

  async restore(id: string, windowId: number): Promise<RestoreResult> {
    const batches = await this.gateway.load();
    const batch = batches.find(batch => batch.id === id);
    if (!batch) throw new Error('This recovery batch no longer exists.');
    const result: RestoreResult = { reopened: 0, failed: 0 };
    for (const entry of batch.entries) {
      if (!canReopen(entry.status)) continue;
      const previous = entry.status;
      entry.status = 'reopening';
      await this.gateway.save(batches);
      try {
        entry.reopenedTabId = await this.gateway.reopen(entry.tab, windowId);
        entry.status = 'reopened'; delete entry.error; result.reopened++;
      } catch (error) { entry.status = previous; entry.error = errorText(error); result.failed++; }
      await this.gateway.save(batches);
    }
    return result;
  }

  async delete(id: string): Promise<void> {
    const batches = await this.gateway.load();
    await this.gateway.save(batches.filter(batch => batch.id !== id));
  }
}
