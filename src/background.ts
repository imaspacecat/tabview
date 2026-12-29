import { groupingAPI } from './browser-groups';
import { validateBindings } from './keybindings';
import { RecoveryService } from './recovery';
import { DEFAULT_PREFERENCES } from './types';
import type { GroupResult, Preferences, RecoveryBatch, Request, Response, Snapshot, TabRecord } from './types';

const METADATA = 'tabview.metadata.v1';
const RECOVERY = 'tabview.recovery.v1';
const PREFERENCES = 'tabview.preferences.v1';
const dashboardUrl = browser.runtime.getURL('index.html');
interface Metadata { key: string; openedAt?: number }
const metadata = new Map<number, Promise<Metadata>>();

function isInScope(tab: browser.tabs.Tab): tab is browser.tabs.Tab & { id: number; windowId: number } {
  return tab.id !== undefined && tab.windowId !== undefined && !tab.incognito && !tab.url?.startsWith(dashboardUrl);
}

function hasKnownUrl(url: string | undefined): boolean {
  // Zen's window-sync mirrors can report about:blank for a real tab. Closing
  // that mirror closes the original too, and this URL cannot recover it.
  return !!url?.trim() && !/^about:blank(?:[?#]|$)/i.test(url.trim());
}

function isManaged(tab: browser.tabs.Tab): tab is browser.tabs.Tab & { id: number; windowId: number } {
  return isInScope(tab) && hasKnownUrl(tab.url);
}

async function getMetadata(id: number, created = false): Promise<Metadata> {
  const known = metadata.get(id);
  if (known) return known;
  const promise = (async () => {
    let saved: Metadata | undefined;
    try { saved = await browser.sessions.getTabValue(id, METADATA) as Metadata | undefined; } catch {}
    const value: Metadata = saved?.key ? saved : { key: crypto.randomUUID(), ...(created ? { openedAt: Date.now() } : {}) };
    try { await browser.sessions.setTabValue(id, METADATA, value); } catch {}
    return value;
  })().catch(error => { metadata.delete(id); throw error; });
  metadata.set(id, promise);
  return promise;
}

async function record(tab: browser.tabs.Tab): Promise<TabRecord> {
  if (!isManaged(tab)) throw new Error('This tab is outside the dashboard scope.');
  const value = await getMetadata(tab.id);
  return {
    id: tab.id, key: value.key, windowId: tab.windowId, index: tab.index,
    title: tab.title ?? tab.url ?? 'Untitled', url: tab.url ?? '',
    groupId: (tab as browser.tabs.Tab & { groupId?: number }).groupId,
    openedAt: value.openedAt, lastAccessed: tab.lastAccessed,
    pinned: tab.pinned, audible: tab.audible ?? false, hidden: tab.hidden ?? false,
    discarded: tab.discarded ?? false, cookieStoreId: tab.cookieStoreId, favIconUrl: tab.favIconUrl,
  };
}

async function readTabs(): Promise<Pick<Snapshot, 'tabs' | 'unavailableTabs'>> {
  const tabs = (await browser.tabs.query({})).filter(isInScope);
  const records = await Promise.allSettled(tabs.filter(isManaged).map(record));
  return {
    tabs: records.flatMap(result => result.status === 'fulfilled' ? [result.value] : []),
    unavailableTabs: tabs.filter(tab => !hasKnownUrl(tab.url)).length,
  };
}

async function listTabs(): Promise<TabRecord[]> { return (await readTabs()).tabs; }

const recovery = new RecoveryService({
  list: listTabs,
  get: async id => record(await browser.tabs.get(id)),
  remove: async ids => {
    // A rejected bulk request may still have removed some tabs.
    try {
      await browser.tabs.remove(ids);
      return new Map();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const remaining = new Set((await browser.tabs.query({})).map(tab => tab.id));
      return new Map(ids.filter(id => remaining.has(id)).map(id => [id, message]));
    }
  },
  load: async () => (await browser.storage.local.get(RECOVERY))[RECOVERY] ?? [] as RecoveryBatch[],
  save: batches => browser.storage.local.set({ [RECOVERY]: batches }),
  reopen: async (tab, fallbackWindowId) => {
    if (!hasKnownUrl(tab.url)) throw new Error('The original URL was unavailable. Use the browser’s Recently Closed Tabs or Windows to recover it.');
    let windowId = fallbackWindowId;
    try { await browser.windows.get(tab.windowId); windowId = tab.windowId; } catch {}
    const container = tab.cookieStoreId && tab.cookieStoreId !== 'firefox-default' ? tab.cookieStoreId : undefined;
    if (container && !await browser.permissions.contains({ permissions: ['cookies'] })) {
      throw new Error('Container permission is needed to reopen this tab in its original container.');
    }
    const lazy = /^https?:/i.test(tab.url) && !tab.pinned;
    const created = await browser.tabs.create({
      windowId, url: tab.url, active: false, pinned: tab.pinned,
      ...(container ? { cookieStoreId: container } : {}),
      ...(lazy ? { discarded: true, title: tab.title } : {}),
    });
    if (created.id === undefined) throw new Error('The browser did not return a tab ID.');
    return created.id;
  },
});

let queue: Promise<unknown> = Promise.resolve();
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}
browser.tabs.onCreated.addListener(tab => {
  if (isManaged(tab)) void getMetadata(tab.id, true).then(changed).catch(console.error);
  else changed();
});
browser.tabs.onRemoved.addListener(id => { metadata.delete(id); changed(); });
for (const event of [browser.tabs.onUpdated, browser.tabs.onActivated, browser.tabs.onMoved, browser.tabs.onAttached, browser.tabs.onDetached, browser.permissions.onAdded, browser.permissions.onRemoved]) event.addListener(changed);
browser.storage.onChanged.addListener((changes, area) => { if (area === 'local' && PREFERENCES in changes) changed(); });
const groupAPI = groupingAPI();
if (groupAPI) for (const event of [groupAPI.groups.onCreated, groupAPI.groups.onUpdated, groupAPI.groups.onRemoved, groupAPI.groups.onMoved]) event.addListener(changed);
const ports = new Set<browser.runtime.Port>();
let changeTimer: ReturnType<typeof setTimeout> | undefined;
function notifyDashboards(exceptTab?: number): void {
  clearTimeout(changeTimer);
  changeTimer = undefined;
  for (const port of ports) {
    if (exceptTab !== undefined && port.sender?.tab?.id === exceptTab) continue;
    try { port.postMessage({ type: 'changed' }); } catch { ports.delete(port); }
  }
}
function changed(): void {
  clearTimeout(changeTimer);
  changeTimer = setTimeout(notifyDashboards, 100);
}
browser.runtime.onConnect.addListener(port => {
  if (port.name !== 'tabview') return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
});

const ready = (async () => {
  await listTabs();
  await recovery.reconcile();
})();
void ready.catch(console.error);

async function openDashboard(): Promise<void> {
  const tabs = await browser.tabs.query({});
  const existing = tabs.find(tab => !tab.incognito && tab.url === dashboardUrl);
  if (existing?.id !== undefined && existing.windowId !== undefined) {
    await browser.tabs.update(existing.id, { active: true });
    await browser.windows.update(existing.windowId, { focused: true });
  } else await browser.tabs.create({ url: dashboardUrl });
}
browser.action.onClicked.addListener(() => { void openDashboard().catch(console.error); });
browser.commands.onCommand.addListener(command => { if (command === 'open-dashboard') void openDashboard().catch(console.error); });

function validatePreferences(value: Preferences): Preferences {
  if (!['none', 'domain', 'opened', 'accessed', 'topic', 'browser'].includes(value.group) || !Array.isArray(value.topics)) throw new Error('Invalid settings.');
  if (value.sort !== undefined && !['recent', 'loaded', 'unloaded'].includes(value.sort)) throw new Error('Invalid sort.');
  if (value.layout !== undefined && !['grid', 'list'].includes(value.layout)) throw new Error('Invalid layout.');
  if (value.topics.some(rule => typeof rule.name !== 'string' || !rule.name.trim() || !Array.isArray(rule.keywords) || !rule.keywords.length || rule.keywords.some(word => typeof word !== 'string' || !word.trim()))) throw new Error('Invalid topic rule.');
  return { ...value, keybindings: validateBindings(value.keybindings) };
}

async function handle(request: Request, senderTab?: number): Promise<unknown> {
  await ready;
  switch (request.type) {
    case 'snapshot': {
      const api = groupingAPI();
      const windows = (await browser.windows.getAll({ windowTypes: ['normal'] })).filter(window => !window.incognito && window.id !== undefined);
      let groupingAvailable = !!api;
      let browserGroups: Snapshot['browserGroups'] = [];
      if (api) {
        try { browserGroups = (await api.groups.query({})).filter(group => windows.some(window => window.id === group.windowId)); }
        catch { groupingAvailable = false; }
      }
      return {
        ...await readTabs(),
        preferences: (await browser.storage.local.get(PREFERENCES))[PREFERENCES] ?? DEFAULT_PREFERENCES,
        groupingAvailable, browserGroups, groupWindows: windows.map(window => ({ id: window.id! })),
        containers: await browser.permissions.contains({ permissions: ['cookies'] }),
      } satisfies Snapshot;
    }
    case 'group-tabs': return serialize(async (): Promise<GroupResult> => {
      const api = groupingAPI();
      if (!api) throw new Error('Browser tab grouping is unavailable in this browser.');
      if (!Array.isArray(request.targets) || !request.targets.length || request.targets.some(target => !Number.isInteger(target.id)) || new Set(request.targets.map(target => target.id)).size !== request.targets.length) throw new Error('Select tabs to group.');
      const destination = request.destination;
      if (!destination || typeof destination !== 'object') throw new Error('Choose a destination group.');
      const existing = 'groupId' in destination;
      if (existing ? !Number.isInteger(destination.groupId) : typeof destination.name !== 'string' || !destination.name.trim() || !Number.isInteger(destination.windowId)) throw new Error('Choose a group or enter a new group name and window.');
      const windowId = existing ? (await api.groups.get(destination.groupId)).windowId : destination.windowId;
      const window = await browser.windows.get(windowId);
      if (window.incognito || window.type !== 'normal') throw new Error('Choose a regular browser window.');
      const records = await Promise.all(request.targets.map(async target => {
        const tab = await record(await browser.tabs.get(target.id));
        if (tab.key !== target.key || tab.url !== target.url) throw new Error('Selected tabs changed. Refresh your selection and try again.');
        return tab;
      }));
      records.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      const groupId = await api.tabs.group({ tabIds: records.map(tab => tab.id), ...(existing ? { groupId: destination.groupId } : { createProperties: { windowId } }) });
      let warning: string | undefined;
      if (!existing) {
        try { await api.groups.update(groupId, { title: destination.name.trim() }); }
        catch { warning = 'Tabs were grouped, but the group could not be named. Rename it in the browser.'; }
      }
      changed();
      return { groupId, grouped: records.length, warning };
    });
    case 'activate': {
      const tab = await browser.tabs.get(request.id);
      if (!isManaged(tab)) throw new Error('This tab is no longer available.');
      await browser.tabs.update(request.id, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return null;
    }
    case 'preferences': return serialize(async () => {
      await browser.storage.local.set({ [PREFERENCES]: validatePreferences(request.preferences) });
      return null;
    });
    case 'close': return serialize(async () => {
      try { return await recovery.close(request.targets, request.includePinned, request.includeAudible); }
      finally {
        // The requesting dashboard already refreshes when the operation finishes.
        if (changeTimer !== undefined) notifyDashboards(senderTab);
      }
    });
    case 'recovery': return serialize(() => recovery.reconcile().then(async () => (await browser.storage.local.get(RECOVERY))[RECOVERY] ?? []));
    case 'restore': return serialize(() => recovery.restore(request.id, request.windowId));
    case 'delete-batch': return serialize(() => recovery.delete(request.id));
    default: throw new Error('Unknown request.');
  }
}

browser.runtime.onMessage.addListener((request: Request, sender) => {
  if (sender.id !== browser.runtime.id || sender.url?.split('?')[0] !== dashboardUrl) return;
  return handle(request, sender.tab?.id).then(value => ({ ok: true, value }) satisfies Response<unknown>, error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }) satisfies Response<unknown>);
});
