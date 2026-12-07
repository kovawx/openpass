import { beforeEach, describe, expect, it, vi } from 'vitest';
import CryptoUtils from './crypto';
import { normalizeVaultSecrets, readVault, writeVault } from './vault';
import type { VaultSecret } from './vault';
import { mergeSyncState } from './syncMerge';
import { removeAccountGroup } from './accountOrganization';
import { migrationLink, migrationParts } from './fixtures/otpMigration';
import { UNLOCK_TIMEOUT } from './session';

const transport = vi.hoisted(() => ({ download: vi.fn(), upload: vi.fn(), retention: vi.fn(), versions: vi.fn(), deleteVersions: vi.fn() }));
vi.mock('./s3CloudBackup', () => ({
  downloadLatestBackupStateFromS3: transport.download,
  uploadBackupToS3: transport.upload,
  applyCloudBackupRetention: transport.retention,
  isCloudBackupConflict: (error: Error) => error.name === 'CloudBackupConflict',
  downloadLatestBackupFromS3: vi.fn(), downloadCloudBackupVersion: vi.fn(),
  listCloudBackupVersions: transport.versions, deleteCloudBackupVersions: transport.deleteVersions, testS3CloudBackupConnection: vi.fn()
}));
const local = new Map<string, unknown>();
const session = new Map<string, unknown>();
const download = vi.fn();
const downloadSearch = vi.fn();
const downloadListeners = new Set<(delta: chrome.downloads.DownloadDelta) => void>();
function area(values: Map<string, unknown>) {
  return {
    get: async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, values.get(key)])),
    set: async (updates: Record<string, unknown>) => { Object.entries(updates).forEach(([key, value]) => values.set(key, value)); },
    remove: async (keys: string[]) => { keys.forEach((key) => values.delete(key)); },
    clear: async () => { values.clear(); },
    setAccessLevel: vi.fn().mockResolvedValue(undefined)
  };
}
interface TestResponse { error?: string; success?: boolean; requiresUnlock?: boolean; count?: number; code?: string; locked?: boolean; otpAvailable?: boolean; message?: string; token?: string; secrets?: Array<Record<string, unknown>> }
let listener: (message: Record<string, unknown>, sender: chrome.runtime.MessageSender, respond: (result: TestResponse) => void) => unknown;
const trusted = { id: 'test-extension', url: 'chrome-extension://test-extension/options.html' };
const page = { id: 'test-extension', url: 'https://example.com/login' };
const secret: VaultSecret = { id: 'one', site: 'example.com', secret: 'JBSWY3DPEHPK3PXP', type: 'hotp', counter: 0 };
function message(value: Record<string, unknown>, sender: chrome.runtime.MessageSender = trusted): Promise<TestResponse> {
  return new Promise((resolve) => listener(value, sender, resolve));
}
async function putSecrets(value: VaultSecret[]) {
  local.set('encryptedSecrets', await CryptoUtils.encrypt(JSON.stringify(normalizeVaultSecrets(value)), 'password'));
}
function backup(value: VaultSecret[]) {
  return { format: 'openpass-backup', formatVersion: 1, appVersion: '0.2.1', exportTime: '2026-10-07T00:00:00Z',
    count: value.length, encrypted: false, secrets: value };
}
beforeEach(async () => {
  vi.resetModules(); local.clear(); session.clear();
  transport.download.mockReset(); transport.upload.mockReset(); transport.retention.mockReset();
  transport.versions.mockReset(); transport.deleteVersions.mockReset();
  download.mockReset().mockResolvedValue(41);
  downloadSearch.mockReset().mockResolvedValue([{ id: 41, state: 'complete' }]);
  downloadListeners.clear();
  local.set('sessionExpiresAt', Date.now() + 60000); session.set('sessionKey', 'password');
  const event = () => ({ addListener: vi.fn() });
  vi.stubGlobal('self', { addEventListener: vi.fn() });
  vi.stubGlobal('defineBackground', (callback: () => void) => callback);
  vi.stubGlobal('chrome', {
    runtime: { id: 'test-extension', getURL: (value: string) => `chrome-extension://test-extension/${value}`,
      getManifest: () => ({ version: '0.2.1' }), onInstalled: event(), onStartup: event(), onMessage: { addListener: (value: typeof listener) => { listener = value; } } },
    storage: { local: area(local), session: area(session), onChanged: event() },
    contextMenus: { onClicked: event() },
    tabs: { query: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({}), captureVisibleTab: vi.fn(), onUpdated: event(), onActivated: event() },
    notifications: { create: vi.fn().mockResolvedValue('fixture-notification') },
    permissions: { contains: vi.fn().mockResolvedValue(true) },
    downloads: { download, search: downloadSearch, onChanged: {
      addListener: (listener: (delta: chrome.downloads.DownloadDelta) => void) => downloadListeners.add(listener),
      removeListener: (listener: (delta: chrome.downloads.DownloadDelta) => void) => downloadListeners.delete(listener)
    } },
    alarms: { clear: vi.fn().mockResolvedValue(true), create: vi.fn().mockResolvedValue(undefined), onAlarm: event() }
  });
  const background = await import('../entrypoints/background');
  (background.default as unknown as () => void)();
  await putSecrets([secret]);
});
describe('background authorization and writes', () => {
  it('upgrades a legacy vault once and uses a single password derivation for subsequent unlocks and reads', async () => {
    local.set('deviceOtpEnabled', false);
    local.set('masterPasswordHash', 'legacy-verifier'); local.set('masterPasswordSalt', 'legacy-salt');
    session.clear(); local.delete('sessionExpiresAt');
    const request = { action: 'migrateVaultForUnlock', password: 'password' };
    expect(await message(request)).toMatchObject({ success: true });
    const ciphertext = String(local.get('encryptedSecrets'));
    expect(CryptoUtils.isVaultCiphertext(ciphertext)).toBe(true);
    expect(local.get('masterPasswordHash')).toBeNull();
    expect(local.has('vaultSessionKey')).toBe(false);
    expect(Object.keys(session.get('vaultSessionKey') as object)).toEqual(['salt', 'value']);
    session.clear(); local.delete('sessionExpiresAt');
    expect(await message({ ...request, password: 'wrong' })).toMatchObject({ incorrectPassword: true });
    expect(session.has('vaultSessionKey')).toBe(false);
    expect(local.get('encryptedSecrets')).toBe(ciphertext);

    const derivations = vi.spyOn(globalThis.crypto.subtle, 'deriveBits');
    try {
      expect(await message(request)).toMatchObject({ success: true });
      expect((await message({ action: 'getSecrets' })).secrets).toMatchObject([secret]);
      expect((await readVault())[0]).toMatchObject(secret);
      expect(derivations).toHaveBeenCalledTimes(1);
      expect(derivations.mock.calls[0][0]).toMatchObject({ name: 'PBKDF2', iterations: 300000 });
      expect(local.get('encryptedSecrets')).toBe(ciphertext);
    } finally { derivations.mockRestore(); }
  });

  it('imports a complete Google migration once and restricts it to unlocked extension pages', async () => {
    const request = { action: 'importOtpMigration', links: migrationLink };
    expect((await message(request, page)).error).toContain('扩展页面');
    expect((await message({ ...request, links: migrationParts[0] })).error).toContain('还缺少 1 张');
    const previous = await readVault();
    const [first, second] = await Promise.all([message(request), message(request)]);
    expect(first).toMatchObject({ success: true, imported: 2, skipped: 0 });
    expect(second).toMatchObject({ success: true, imported: 0, skipped: 2 });
    expect(first.secrets).toBeUndefined();
    const records = await readVault();
    expect(records[0]).toEqual(previous[0]);
    expect(records.slice(1)).toMatchObject([{ type: 'totp', name: 'Google · Alice' }, { type: 'hotp', counter: 42 }]);
    session.clear(); local.delete('sessionExpiresAt');
    expect((await message(request)).error).toContain('锁定');
  });

  it('returns matched popup previews and redacted metadata from one daily vault read', async () => {
    await writeVault([secret, { ...secret, id: 'other', site: 'unrelated.example.net' }], 'password');
    session.clear(); local.delete('sessionExpiresAt');
    const request = { action: 'getPopupAccounts', url: 'https://example.com/login' };
    expect(await message(request, page)).toMatchObject({ error: expect.stringContaining('扩展页面') });
    const deriveKey = vi.spyOn(globalThis.crypto.subtle, 'deriveKey');
    try {
      const response = await message(request);
      expect(response).toMatchObject({ locked: true, otpAvailable: true, secrets: [{ id: 'one' }, { id: 'other' }],
        codes: [{ id: 'one', code: expect.stringMatching(/^\d{6}$/), expiresAt: null }] });
      expect(response.secrets?.every(account => !('secret' in account))).toBe(true);
      expect(deriveKey).toHaveBeenCalledTimes(1);
    } finally { deriveKey.mockRestore(); }
  });

  it('allows only a new account append while locked, returns metadata and keeps management protected', async () => {
    await writeVault([secret], 'password');
    const original = (await readVault())[0];
    session.clear(); local.delete('sessionExpiresAt');
    const added = await message({ action: 'appendAccount', account: { ...secret, id: 'one', site: 'github.com', favorite: true }, secrets: [] });
    expect(added).toMatchObject({ success: true, secrets: [{ id: 'one' }, { site: 'github.com', favorite: false }] });
    expect(JSON.stringify(added)).not.toContain(secret.secret);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedSecrets')), 'password'))[0]).toEqual(original);
    const before = local.get('encryptedSecrets');
    expect((await message({ action: 'appendAccount', account: secret }, page)).error).toContain('扩展页面');
    for (const request of [{ action: 'saveVault', secrets: [] }, { action: 'setDeviceOtpEnabled', enabled: false },
      { action: 'changeMasterPassword' }, { action: 'setBackupPassword', password: 'backup-password' },
      { action: 'restoreVault' }, { action: 'prepareVaultClear', scope: 'local' }]) {
      expect((await message(request)).error).toContain('锁定');
    }
    expect(local.get('encryptedSecrets')).toBe(before);
    const snapshots = local.get('backupSnapshots') as Array<{ data: { encryptedData: string } }>;
    expect(JSON.parse(await CryptoUtils.decrypt(snapshots[0].data.encryptedData, 'password'))).toHaveLength(2);
  });
  it('serializes concurrent daily additions and never reports a saved account as failed when its snapshot fails', async () => {
    await writeVault([secret], 'password'); session.clear();
    const set = chrome.storage.local.set;
    vi.spyOn(chrome.storage.local, 'set').mockImplementation(async updates => {
      if ('backupSnapshots' in updates) throw new Error('fixture quota');
      return set(updates);
    });
    const results = await Promise.all(['first.example', 'second.example'].map(site => message({ action: 'appendAccount', account: { ...secret, site } })));
    expect(results.every(result => result.success)).toBe(true);
    expect(results.every(result => 'warning' in result)).toBe(true);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedSecrets')), 'password'))).toHaveLength(3);
  });
  it('backs up encrypted records while locked and marks success only after the file completes', async () => {
    local.set('enableAutoBackup', true); local.set('enableDirectoryBackup', true);
    local.set('backupFileDestination', 'downloads');
    local.set('enableBackupEncryption', true); local.set('sitesList', [{ site: secret.site }]);
    session.clear(); local.delete('sessionExpiresAt');
    downloadSearch.mockResolvedValue([{ id: 41, state: 'in_progress' }]);
    const result = message({ action: 'testAutoBackup' });
    await vi.waitFor(() => expect(downloadSearch).toHaveBeenCalled());
    expect(local.get('lastBackupTime')).toBeUndefined();
    let retryCleared = false;
    const clearRetry = message({ action: 'clearLocalBackupRetry' }).then(() => { retryCleared = true; });
    await Promise.resolve(); expect(retryCleared).toBe(false);
    for (const listener of downloadListeners) listener({ id: 41, state: { current: 'complete' } });
    expect(await result).toMatchObject({ success: true });
    await clearRetry;
    const payload = JSON.parse(decodeURIComponent(download.mock.calls[0][0].url.split(',')[1]));
    expect(payload.encrypted).toBe(true); expect(payload.secrets).toBeUndefined();
    expect(JSON.parse(await CryptoUtils.decrypt(payload.encryptedData, 'password'))[0].secret).toBe(secret.secret);
    expect(local.get('localBackupStatus')).toMatchObject({ state: 'success', needAuth: false, nextRetryAt: null });
    expect(local.get('lastBackupTime')).toBeTruthy();
  });
  it('saves an account while the file backup waits for the browser download', async () => {
    local.set('enableAutoBackup', true); local.set('enableDirectoryBackup', true);
    local.set('backupFileDestination', 'downloads');
    downloadSearch.mockResolvedValue([{ id: 41, state: 'in_progress' }]);
    const backup = message({ action: 'testAutoBackup' });
    await vi.waitFor(() => expect(downloadSearch).toHaveBeenCalled());
    const previous = await readVault();
    const saved = vi.fn();
    const editing = message({ action: 'saveVault', expectedSecrets: JSON.stringify(previous),
      secrets: [{ ...previous[0], name: 'Edited during download' }], triggerSnapshot: true }).then(saved);
    try {
      await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ success: true })), { timeout: 3000 });
      expect((await readVault())[0].name).toBe('Edited during download');
      expect(local.get('lastBackupTime')).toBeUndefined();
    } finally {
      for (const listener of downloadListeners) listener({ id: 41, state: { current: 'complete' } });
      await Promise.all([editing, backup]);
    }
    expect(await backup).toMatchObject({ success: true });
    expect((await readVault())[0].name).toBe('Edited during download');
  });
  it.each(['legacy', 'v2 repair', 'v2'])('unlocks a %s vault while automatic file backup waits', async format => {
    const unlock = { action: 'migrateVaultForUnlock', password: 'password' };
    if (format !== 'legacy') {
      expect(await message(unlock)).toMatchObject({ success: true });
      if (format === 'v2 repair') local.delete('deviceOtpRevision');
    }
    local.set('enableAutoBackup', true); local.set('enableDirectoryBackup', true);
    local.set('backupFileDestination', 'downloads');
    local.set('enableBackupEncryption', true);
    session.clear(); local.delete('sessionExpiresAt');
    downloadSearch.mockResolvedValue([{ id: 41, state: 'in_progress' }]);
    const running = message({ action: 'testAutoBackup' });
    await vi.waitFor(() => expect(downloadSearch).toHaveBeenCalled());
    const reopened = vi.fn();
    const unlockResult = message(unlock).then(reopened);
    try {
      await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ success: true }), { timeout: 4000 });
      expect((await readVault())[0]).toMatchObject(secret);
      expect(CryptoUtils.isVaultCiphertext(String(local.get('encryptedSecrets')))).toBe(true);
      expect(local.get('deviceOtpRevision')).toBe(local.get('encryptedSecrets'));
      expect(local.get('lastBackupTime')).toBeUndefined();
    } finally {
      for (const listener of downloadListeners) listener({ id: 41, state: { current: 'complete' } });
      await unlockResult;
      expect(await running).toMatchObject({ success: true });
    }
  });
  it('discards an expired legacy unlock before its queued migration starts', async () => {
    session.clear(); local.delete('sessionExpiresAt');
    const ciphertext = local.get('encryptedSecrets');
    const time = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(time);
    let resume!: () => void;
    const stopped = new Promise<void>(resolve => { resume = resolve; });
    const localStorage = chrome.storage.local as unknown as ReturnType<typeof area>;
    const get = localStorage.get;
    const localGet = vi.spyOn(localStorage, 'get').mockImplementation(async keys => {
      if (keys.includes('pendingSecret')) await stopped;
      return get(keys);
    });
    const first = message({ action: 'migrateVaultForUnlock', password: 'wrong' });
    const unlock = message({ action: 'migrateVaultForUnlock', password: 'password', deadline: time + UNLOCK_TIMEOUT });
    try {
      await vi.waitFor(() => expect(localGet).toHaveBeenCalledWith(expect.arrayContaining(['encryptedSecrets', 'pendingSecret'])));
      clock.mockReturnValue(time + UNLOCK_TIMEOUT);
      resume();
      expect(await first).toMatchObject({ incorrectPassword: true });
      expect(await unlock).toMatchObject({ error: expect.stringContaining('解锁超时') });
    } finally {
      resume();
      clock.mockRestore();
      localGet.mockRestore();
    }
    expect(session.has('sessionKey')).toBe(false);
    expect(local.get('encryptedSecrets')).toBe(ciphertext);
  });
  it('keeps the last full success and historical snapshots on failure, backs off and suppresses repeated alerts', async () => {
    local.set('enableAutoBackup', true); local.set('enableDirectoryBackup', true);
    local.set('backupFileDestination', 'downloads');
    local.set('enableBackupEncryption', true); local.set('backupFrequency', 'daily');
    local.set('lastBackupTime', '2026-10-01T00:00:00Z');
    local.set('nextBackupTime', '2026-10-02T00:00:00Z');
    download.mockRejectedValue(new Error('fixture disk failure'));
    expect(await message({ action: 'testAutoBackup' })).toMatchObject({ success: false });
    expect(local.get('lastBackupTime')).toBe('2026-10-01T00:00:00Z');
    expect(local.get('nextBackupTime')).toBe('2026-10-02T00:00:00Z');
    const status = local.get('localBackupStatus') as { nextRetryAt: string };
    expect(Date.parse(status.nextRetryAt)).toBeGreaterThan(Date.now() + 14 * 60000);
    expect(local.get('backupSnapshots')).toHaveLength(1);
    const notices = vi.mocked(chrome.notifications.create).mock.calls.length;
    await message({ action: 'testAutoBackup' });
    expect(local.get('backupSnapshots')).toHaveLength(1);
    expect(vi.mocked(chrome.notifications.create).mock.calls.length).toBe(notices);
    const alarm = vi.mocked(chrome.alarms.onAlarm.addListener).mock.calls[0][0];
    const attempts = download.mock.calls.length;
    await alarm({ name: 'openpass-auto-backup', scheduledTime: Date.now() });
    expect(download).toHaveBeenCalledTimes(attempts);
    download.mockResolvedValue(41);
    expect(await message({ action: 'testAutoBackup' })).toMatchObject({ success: true });
    expect(local.get('localBackupStatus')).toMatchObject({ state: 'success', nextRetryAt: null });
  });
  it('rejects empty target configuration and does not silently migrate legacy directories', async () => {
    local.set('enableAutoBackup', true); local.set('enableLocalSnapshot', false);
    expect(await message({ action: 'testAutoBackup' })).toMatchObject({ success: false, error: '请至少启用一个备份目标' });
    local.set('enableDirectoryBackup', true); local.set('backupDirectory', 'legacy-backup');
    expect(await message({ action: 'testAutoBackup' })).toMatchObject({ success: false });
    expect(download).not.toHaveBeenCalled();
  });
  it('still writes the encrypted file when snapshot storage fails and reports partial completion', async () => {
    local.set('enableAutoBackup', true); local.set('enableDirectoryBackup', true);
    local.set('backupFileDestination', 'downloads'); local.set('enableBackupEncryption', true);
    const set = chrome.storage.local.set;
    vi.spyOn(chrome.storage.local, 'set').mockImplementation(async updates => {
      if ('backupSnapshots' in updates) throw new Error('fixture snapshot quota');
      return set(updates);
    });
    expect(await message({ action: 'testAutoBackup' })).toMatchObject({ success: false, error: expect.stringContaining('文件已保存') });
    expect(download).toHaveBeenCalledOnce();
    expect(local.get('lastBackupTime')).toBeUndefined();
    expect(local.get('localBackupStatus')).toMatchObject({ state: 'partial', lastSnapshotAt: null, lastFileAt: expect.any(String) });
    expect(chrome.notifications.create).toHaveBeenCalledWith(expect.objectContaining({ title: '自动备份部分完成' }));
  });
  it('scans while management is locked without navigating to authentication', async () => {
    local.set('isSetupComplete', true); session.clear(); local.delete('sessionExpiresAt');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(chrome.tabs.captureVisibleTab).mockRejectedValue(new Error('fixture capture reached'));
      expect(await message({ action: 'startQrScan' }, { ...page, tab: { id: 7, windowId: 1 } as chrome.tabs.Tab }))
        .toMatchObject({ error: 'fixture capture reached' });
      expect(chrome.tabs.captureVisibleTab).toHaveBeenCalled();
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(chrome.notifications.create).not.toHaveBeenCalledWith(expect.objectContaining({ title: '请先解锁 OpenPass' }));
    } finally { errorLog.mockRestore(); }
  });
  it('returns an actual QR capture failure to the caller instead of reporting success', async () => {
    local.set('isSetupComplete', true);
    vi.mocked(chrome.tabs.captureVisibleTab).mockRejectedValue(new Error('Cannot access contents of url chrome://settings'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await message({ action: 'scanQrSelection', rect: { x: 0, y: 0, width: 1, height: 1 } },
        { ...page, tab: { id: 7, windowId: 1 } as chrome.tabs.Tab });
      expect(result.error).toContain('浏览器保护'); expect(result.success).toBeUndefined();
      expect(chrome.tabs.create).not.toHaveBeenCalled();
    } finally { errorLog.mockRestore(); }
  });
  it('saves group deletion and favorites through the authorized vault path with a portable snapshot', async () => {
    const organized = { ...secret, group: '工作', favorite: true, updatedAt: '2030-01-01T00:00:00Z' };
    await writeVault([organized], 'password');
    let current = await readVault();
    const result = await message({ action: 'saveVault', secrets: removeAccountGroup(current, '工作'),
      expectedSecrets: JSON.stringify(current), triggerSnapshot: true });
    expect(result.success).toBe(true);
    current = await readVault();
    expect(current).toMatchObject([{ ...secret, group: '', favorite: true }]);
    expect(local.get('secretTombstones')).toEqual([]);
    expect(mergeSyncState(current, [], [organized], []).secrets).toMatchObject([{ group: '', favorite: true }]);
    const snapshots = local.get('backupSnapshots') as Array<{ data: { encryptedData: string } }>;
    expect(JSON.parse(await CryptoUtils.decrypt(snapshots[0].data.encryptedData, 'password'))).toMatchObject([{ group: '', favorite: true }]);
    session.clear();
    expect((await message({ action: 'getSecrets' })).secrets).toMatchObject([{ group: '', favorite: true }]);
    expect((await message({ action: 'saveVault', secrets: current, expectedSecrets: JSON.stringify(current) })).error).toContain('锁定');
  });
  it('uses the shared alarm for cloud-only work and preserves it when local scheduling is disabled', async () => {
    local.set('enableAutoBackup', false); local.set('cloudBackupSettings', { enabled: true });
    expect(await message({ action: 'updateBackupSchedule' })).toMatchObject({ success: true });
    expect(chrome.alarms.create).toHaveBeenLastCalledWith('openpass-auto-backup', { delayInMinutes: 1, periodInMinutes: 5 });
    expect(chrome.alarms.clear).toHaveBeenCalledWith('openpass-cloud-backup-pull');
    local.set('cloudBackupSettings', { enabled: false });
    const creations = vi.mocked(chrome.alarms.create).mock.calls.length;
    await message({ action: 'updateBackupSchedule' });
    expect(vi.mocked(chrome.alarms.create).mock.calls.length).toBe(creations);
  });
  it('clears only the local vault, disables sync and never downloads or deletes cloud backups', async () => {
    local.set('cloudBackupSettings', { enabled: true, bucket: 'fixture' });
    local.set('backupSnapshots', [{ data: backup([secret]) }]);
    const preview = await message({ action: 'prepareVaultClear', scope: 'local' });
    expect(await message({ action: 'clearVault', token: preview.token, confirmation: 'DELETE' })).toMatchObject({ success: true, scope: 'local' });
    expect(await readVault()).toEqual([]);
    expect(local.get('cloudBackupSettings')).toMatchObject({ enabled: false, bucket: 'fixture' });
    expect(local.has('backupSnapshots')).toBe(false);
    expect(local.get('secretTombstones')).toEqual([]);
    expect(transport.download).not.toHaveBeenCalled(); expect(transport.deleteVersions).not.toHaveBeenCalled(); expect(transport.upload).not.toHaveBeenCalled();
  });
  it('rejects missing confirmation, stale data and untrusted clear requests without modifying the vault', async () => {
    const preview = await message({ action: 'prepareVaultClear', scope: 'local' });
    expect((await message({ action: 'clearVault', token: preview.token, confirmation: '' })).error).toContain('确认');
    await putSecrets([{ ...secret, name: 'changed' }]);
    expect((await message({ action: 'clearVault', token: preview.token, confirmation: 'DELETE' })).error).toContain('已变更');
    expect((await message({ action: 'prepareVaultClear', scope: 'local' }, page)).error).toContain('扩展页面');
    expect((await readVault())[0].name).toBe('changed');
  });
  it('binds an individual history deletion to the reviewed configuration and refuses current versions', async () => {
    transport.versions.mockResolvedValue([{ key: 'history-old', current: false }, { key: 'history-current', current: true }]);
    expect((await message({ action: 'prepareCloudVersionDelete', key: 'history-current' })).error).toContain('受保护');
    const preview = await message({ action: 'prepareCloudVersionDelete', key: 'history-old' });
    local.set('cloudBackupSettings', { enabled: true, bucket: 'changed' });
    expect((await message({ action: 'deleteCloudBackupVersion', token: preview.token, confirmation: 'DELETE' })).error).toContain('配置已变更');
    expect(transport.deleteVersions).not.toHaveBeenCalled();
    session.clear();
    expect((await message({ action: 'prepareCloudVersionDelete', key: 'history-old' })).error).toContain('锁定');
  });
  it('does not report a manual synchronization as successful when locked or disabled', async () => {
    expect(await message({ action: 'syncLatestCloudBackup' })).toMatchObject({ error: '云端同步未启用' });
    local.set('cloudBackupSettings', { enabled: true });
    session.clear();
    expect(await message({ action: 'syncLatestCloudBackup' })).toMatchObject({ error: '请先解锁 OpenPass' });
    expect(transport.upload).not.toHaveBeenCalled();
    expect(transport.download).not.toHaveBeenCalled();
  });
  it('sends only matching metadata to content scripts and refuses another site', async () => {
    const result = await message({ action: 'getSecrets' }, page);
    expect(result.secrets![0].id).toBe('one'); expect(result.secrets![0].secret).toBeUndefined();
    expect((await message({ action: 'generateCode', id: 'one' }, { ...page, url: 'https://other.org/' })).error).toContain('不匹配');
    expect((await message({ action: 'saveVault', secrets: [] }, page)).error).toContain('扩展页面');
  });
  it('skips vault decryption for an unrelated page with an indexed site list', async () => {
    await writeVault([secret], 'password');
    session.clear(); local.delete('sessionExpiresAt');
    const derive = vi.spyOn(globalThis.crypto.subtle, 'deriveKey');
    try {
      expect(await message({ action: 'getSecrets' }, { ...page, url: 'https://other.org/' })).toEqual({ secrets: [], locked: true });
      expect(derive).not.toHaveBeenCalled();
      expect((await message({ action: 'getSecrets' }, page)).secrets).toMatchObject([{ id: 'one' }]);
      expect(derive).toHaveBeenCalledTimes(1);
    } finally { derive.mockRestore(); }
  });
  it('batches page previews for allowed accounts without advancing HOTP counters', async () => {
    await writeVault([secret, { ...secret, id: 'same-domain', site: 'auth.example.com' },
      { ...secret, id: 'another-domain', site: 'other.org' }], 'password');
    session.clear(); local.delete('sessionExpiresAt');
    const derive = vi.spyOn(globalThis.crypto.subtle, 'deriveKey');
    try {
      const request = { action: 'previewPageCodes', ids: ['one', 'same-domain', 'another-domain'] };
      expect(await message(request, page)).toEqual({
        codes: ['one', 'same-domain'].map(id => ({ id, code: expect.stringMatching(/^\d{6}$/), expiresAt: null }))
      });
      expect(derive).toHaveBeenCalledTimes(1);
      expect((await message({ action: 'getSecrets' }, page)).secrets?.every(account => account.counter === 0)).toBe(true);
    } finally { derive.mockRestore(); }
  });
  it('rejects locked preview and fill, including an expired session', async () => {
    local.set('deviceOtpEnabled', false);
    local.set('sessionExpiresAt', Date.now() - 1);
    expect(await message({ action: 'getSecrets' }, page)).toMatchObject({ secrets: [], locked: true, otpAvailable: false });
    expect((await message({ action: 'consumeCode', id: 'one' }, page)).error).toContain('请先解锁');
    expect(session.has('sessionKey')).toBe(false);
  });
  it('matches, previews and consumes after restart while management remains locked', async () => {
    await writeVault([secret], 'password');
    session.clear(); local.delete('sessionExpiresAt');
    const accounts = await message({ action: 'getSecrets' }, page);
    expect(accounts).toMatchObject({ locked: true, otpAvailable: true, secrets: [{ id: 'one', site: 'example.com' }] });
    expect(accounts.secrets![0].secret).toBeUndefined();
    expect(JSON.stringify(Object.fromEntries(local))).not.toContain('password');
    expect((await message({ action: 'getSecrets' })).secrets![0].secret).toBeUndefined();
    const preview = await message({ action: 'generateCode', id: 'one' }, page);
    expect(preview.code).toMatch(/^\d{6}$/);
    const [first, second] = await Promise.all([
      message({ action: 'consumeCode', id: 'one' }, page), message({ action: 'consumeCode', id: 'one' }, page)
    ]);
    expect(first.code).toBe(preview.code); expect(second.code).not.toBe(first.code);
    expect((await message({ action: 'saveVault', secrets: [] })).error).toContain('锁定');
    expect((await message({ action: 'restoreVault', backupData: backup([]), mode: 'replace' })).error).toContain('锁定');
    expect((await message({ action: 'setDeviceOtpEnabled', enabled: false })).error).toContain('锁定');
    expect((await message({ action: 'generateCode', secret: secret.secret })).code).toMatch(/^\d{6}$/);
    expect((await message({ action: 'consumeCode', id: 'one' }, { ...page, url: 'https://other.org/' })).error).toContain('不匹配');
    session.set('sessionKey', 'password'); local.set('sessionExpiresAt', Date.now() + 60000);
    expect((await readVault())[0].counter).toBe(2);
    await writeVault([{ ...secret, counter: 0 }], 'password');
    session.clear();
    expect((await message({ action: 'generateCode', id: 'one' }, page)).code).not.toBe(preview.code);
  });
  it('disables device access immediately and rebuilds it only from an unlocked management session', async () => {
    await writeVault([secret], 'password');
    expect((await message({ action: 'setDeviceOtpEnabled', enabled: false })).success).toBe(true);
    expect(local.get('deviceOtpKey')).toBeNull(); expect(local.get('encryptedDeviceOtpSecrets')).toBeNull();
    session.clear();
    expect((await message({ action: 'consumeCode', id: 'one' }, page)).error).toContain('免密已关闭');
    session.set('sessionKey', 'password'); local.set('sessionExpiresAt', Date.now() + 60000);
    expect((await message({ action: 'setDeviceOtpEnabled', enabled: true })).success).toBe(true);
    session.clear();
    expect((await message({ action: 'generateCode', id: 'one' }, page)).code).toMatch(/^\d{6}$/);
  });
  it('refuses a stale device copy and explains the one-time initialization for old data', async () => {
    session.clear();
    expect((await message({ action: 'getSecrets' }, page)).message).toContain('初始化');
    session.set('sessionKey', 'password'); local.set('sessionExpiresAt', Date.now() + 60000);
    await writeVault([secret], 'password');
    await putSecrets([{ ...secret, site: 'other.org' }]);
    session.clear();
    expect((await message({ action: 'consumeCode', id: 'one' }, page)).error).toContain('初始化');
  });
  it('serializes management unlock migration with password-free HOTP consumption', async () => {
    const verifier = await CryptoUtils.createMasterPasswordHash('password');
    local.set('masterPasswordHash', verifier.hash); local.set('masterPasswordSalt', verifier.salt);
    await writeVault([secret], 'password');
    session.clear();
    expect((await message({ action: 'migrateVaultForUnlock', password: 'wrong' })).error).toContain('主密码错误');
    expect((await message({ action: 'migrateVaultForUnlock', password: 'password' }, page)).error).toContain('扩展页面');
    const [consumed, migrated] = await Promise.all([
      message({ action: 'consumeCode', id: 'one' }, page),
      message({ action: 'migrateVaultForUnlock', password: 'password' })
    ]);
    expect(consumed.code).toMatch(/^\d{6}$/); expect(migrated.success).toBe(true);
    session.set('sessionKey', 'password'); local.set('sessionExpiresAt', Date.now() + 60000);
    expect((await readVault())[0].counter).toBe(1);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedSecrets')), 'password'))[0].counter).toBe(1);
  });
  it('serializes concurrent HOTP consumption while previews never advance counters', async () => {
    const preview = await message({ action: 'generateCode', id: 'one' }, page);
    const request = { action: 'previewAccountCodes', ids: ['one', 'missing'] };
    expect((await message(request, page)).error).toContain('扩展页面');
    expect(await message(request)).toEqual({ codes: [{ id: 'one', code: preview.code, expiresAt: null }] });
    expect((await readVault())[0].counter).toBe(0);
    const [first, second] = await Promise.all([message({ action: 'consumeCode', id: 'one' }, page), message({ action: 'consumeCode', id: 'one' }, page)]);
    expect(first.code).toBe(preview.code); expect(first.code).not.toBe(second.code);
    expect((await readVault())[0].counter).toBe(2);
  });
  it('rejects stale edits and atomically records deletion with the saved vault', async () => {
    expect((await message({ action: 'saveVault', secrets: [], expectedSecrets: '[]' })).error).toContain('更新');
    const result = await message({ action: 'saveVault', secrets: [], expectedSecrets: JSON.stringify(await readVault()) });
    expect(result.success).toBe(true); expect(await readVault()).toEqual([]);
    expect(local.get('secretTombstones')).toMatchObject([{ id: 'one' }]);
  });
  it('keeps edits and deletions newer than records received from a device with a fast clock', async () => {
    const future = { ...secret, updatedAt: '2030-01-01T00:00:00Z' };
    await putSecrets([future]);
    const current = await readVault();
    expect((await message({ action: 'saveVault', secrets: [{ ...current[0], name: 'edited' }], expectedSecrets: JSON.stringify(current) })).success).toBe(true);
    const edited = await readVault();
    expect(mergeSyncState(edited, [], [future], []).secrets[0].name).toBe('edited');
    await message({ action: 'saveVault', secrets: [], expectedSecrets: JSON.stringify(edited) });
    expect(mergeSyncState([], local.get('secretTombstones') as Parameters<typeof mergeSyncState>[1], [future], []).secrets).toEqual([]);
  });
  it('restores an empty version after preserving the previous encrypted snapshot', async () => {
    expect(await message({ action: 'restoreVault', backupData: backup([]), mode: 'replace' })).toMatchObject({ success: true, count: 0 });
    const snapshots = local.get('backupSnapshots') as Array<{ data: { encryptedData: string } }>;
    expect(JSON.parse(await CryptoUtils.decrypt(snapshots[1].data.encryptedData, 'password'))).toMatchObject([secret]);
  });
  it('changes password without losing the vault, credentials or master-encrypted snapshots', async () => {
    const verifier = await CryptoUtils.createMasterPasswordHash('password');
    local.set('masterPasswordHash', verifier.hash); local.set('masterPasswordSalt', verifier.salt);
    const cloudCredentials = { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret',
      cloudPassword: 'password', cloudPasswordMode: 'master' };
    local.set('encryptedCloudBackupSecrets', await CryptoUtils.encrypt(JSON.stringify(cloudCredentials), 'password'));
    local.set('backupSnapshots', [{ data: { ...backup([secret]), encrypted: true,
      secrets: undefined, encryptedData: await CryptoUtils.encrypt(JSON.stringify([secret]), 'password') } }]);
    expect((await message({ action: 'changeMasterPassword', currentPassword: 'wrong', password: 'new-password' })).error).toContain('密码');
    expect(session.get('sessionKey')).toBe('password');
    expect(await message({ action: 'changeMasterPassword', currentPassword: 'password', password: 'new-password' })).toMatchObject({ success: true });
    expect(CryptoUtils.isVaultCiphertext(String(local.get('encryptedSecrets')))).toBe(true);
    expect(await readVault()).toMatchObject([secret]);
    session.clear();
    expect((await message({ action: 'generateCode', id: 'one' }, page)).code).toMatch(/^\d{6}$/);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedCloudBackupSecrets')), 'new-password'))).toEqual(cloudCredentials);
    const snapshots = local.get('backupSnapshots') as Array<{ data: { encryptedData: string } }>;
    expect(JSON.parse(await CryptoUtils.decrypt(snapshots[0].data.encryptedData, 'new-password'))).toMatchObject([secret]);
    expect((await message({ action: 'appendAccount', account: { ...secret, site: 'github.com' } })).success).toBe(true);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedSecrets')), 'new-password'))).toHaveLength(2);
    await expect(CryptoUtils.decrypt(String(local.get('encryptedSecrets')), 'password')).rejects.toThrow();
  });
  it('initializes independent-password backup writing under the backend lock and includes subsequent daily additions', async () => {
    await writeVault([secret], 'password');
    local.set('enableBackupEncryption', true); local.set('useMasterPasswordForBackup', false);
    expect(await message({ action: 'setBackupPassword', password: 'backup-password' })).toMatchObject({ success: true });
    session.clear();
    expect((await message({ action: 'appendAccount', account: { ...secret, site: 'github.com' } })).success).toBe(true);
    expect(JSON.parse(await CryptoUtils.decrypt(String(local.get('encryptedSecretsForBackup')), 'backup-password'))).toHaveLength(2);
  });
});
describe('conditional cloud synchronization', () => {
  beforeEach(() => { local.set('cloudBackupSettings', { enabled: true }); });
  it('saves during a cloud pull and uses the edit when preparing the merge', async () => {
    let finish!: (value: unknown) => void;
    transport.download.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    transport.upload.mockResolvedValue({ etag: 'new-etag', snapshotKey: 'new-key' });
    const syncing = message({ action: 'syncLatestCloudBackup' });
    await vi.waitFor(() => expect(transport.download).toHaveBeenCalledOnce());
    const records = await readVault();
    const saved = vi.fn();
    const editing = message({ action: 'saveVault', expectedSecrets: JSON.stringify(records),
      secrets: [{ ...records[0], name: 'Edited during pull' }], triggerSnapshot: true }).then(saved);
    try {
      await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ success: true })), { timeout: 3000 });
      expect(transport.upload).not.toHaveBeenCalled();
    } finally {
      finish({ etag: 'remote-etag', backupData: backup([{ ...secret, id: 'remote', site: 'remote.example' }]) });
      await Promise.all([editing, syncing]);
    }
    expect(await syncing).toMatchObject({ success: true });
    expect(await readVault()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'one', name: 'Edited during pull' }), expect.objectContaining({ id: 'remote' })]));
  });
  it('saves and deletes during cloud upload without applying the older merged data locally', async () => {
    transport.download.mockResolvedValue({ etag: 'remote-etag', backupData: backup([{ ...secret, id: 'remote', site: 'remote.example' }]) });
    let finish!: (value: unknown) => void;
    transport.upload.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const syncing = message({ action: 'syncLatestCloudBackup' });
    await vi.waitFor(() => expect(transport.upload).toHaveBeenCalledOnce(), { timeout: 4000 });
    const records = await readVault();
    const saved = vi.fn();
    const editing = message({ action: 'saveVault', expectedSecrets: JSON.stringify(records),
      secrets: [{ ...secret, id: 'added', site: 'added.example' }], triggerSnapshot: true }).then(saved);
    try {
      await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ success: true })), { timeout: 3000 });
      expect((await readVault()).map(entry => entry.id)).toEqual(['added']);
    } finally {
      finish({ etag: 'uploaded-etag', snapshotKey: 'new-key' });
      await Promise.all([editing, syncing]);
    }
    expect(await syncing).toMatchObject({ error: expect.stringContaining('本地数据已更新') });
    expect((await readVault()).map(entry => entry.id)).toEqual(['added']);
    expect(local.get('secretTombstones')).toMatchObject([{ id: 'one' }]);
    expect(local.has('cloudBackupLastPulledETag')).toBe(false);
    expect(local.get('cloudBackupStatus')).toMatchObject({ state: 'pending' });
    expect(chrome.alarms.create).toHaveBeenCalledWith('openpass-cloud-backup-retry', { delayInMinutes: 5 });

    const previousUpload = transport.upload.mock.calls[0][0];
    transport.download.mockResolvedValue({ etag: 'uploaded-etag', backupData: previousUpload });
    transport.upload.mockResolvedValue({ etag: 'retry-etag', snapshotKey: 'retry-key' });
    expect(await message({ action: 'syncLatestCloudBackup' })).toMatchObject({ success: true });
    expect((await readVault()).map(entry => entry.id).sort()).toEqual(['added', 'remote']);
    expect(local.get('cloudBackupLastPulledETag')).toBe('retry-etag');
  });
  it.each(['legacy', 'v2'])('unlocks a %s vault while a cloud pull is pending', async format => {
    const unlock = { action: 'migrateVaultForUnlock', password: 'password' };
    if (format === 'v2') expect(await message(unlock)).toMatchObject({ success: true });
    let finishDownload!: (value: unknown) => void;
    transport.download.mockImplementation(() => new Promise(resolve => { finishDownload = resolve; }));
    transport.upload.mockResolvedValue({ etag: 'merged-etag', snapshotKey: 'next-key' });
    const syncing = message({ action: 'syncLatestCloudBackup' });
    await vi.waitFor(() => expect(transport.download).toHaveBeenCalledOnce());
    session.clear(); local.delete('sessionExpiresAt');
    const incorrect = vi.fn();
    const reopened = vi.fn();
    const rejected = message({ ...unlock, password: 'wrong' }).then(incorrect);
    const accepted = message(unlock).then(reopened);
    try {
      await vi.waitFor(() => expect(incorrect).toHaveBeenCalledWith(expect.objectContaining({ incorrectPassword: true })), { timeout: 4000 });
      await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ success: true }), { timeout: 4000 });
      expect((await readVault())[0]).toMatchObject(secret);
      expect(CryptoUtils.isVaultCiphertext(String(local.get('encryptedSecrets')))).toBe(true);
      expect(transport.upload).not.toHaveBeenCalled();
    } finally {
      finishDownload({ etag: 'remote-etag', backupData: backup([secret]) });
      await Promise.all([rejected, accepted, syncing]);
    }
    expect(await syncing).toMatchObject({ success: true });
  });
  it('unlocks a legacy vault during cloud upload and rejects its stale local commit', async () => {
    local.set('encryptedCloudBackupSecrets', await CryptoUtils.encrypt('{}', 'password'));
    const remote = { ...secret, id: 'remote', site: 'remote.example' };
    transport.download.mockResolvedValue({ etag: 'remote-etag', backupData: backup([remote]) });
    let finishUpload!: (value: unknown) => void;
    transport.upload.mockImplementation(() => new Promise(resolve => { finishUpload = resolve; }));
    const syncing = message({ action: 'syncLatestCloudBackup' });
    await vi.waitFor(() => expect(transport.upload).toHaveBeenCalledOnce(), { timeout: 4000 });
    session.clear(); local.delete('sessionExpiresAt');
    const response = vi.fn();
    const unlocking = message({ action: 'migrateVaultForUnlock', password: 'password' }).then(response);
    try {
      await vi.waitFor(() => expect(response).toHaveBeenCalledWith({ success: true }), { timeout: 4000 });
      expect(await readVault()).toMatchObject([secret]);
    } finally {
      finishUpload({ etag: 'merged-etag', snapshotKey: 'next-key' });
      await unlocking;
      expect(await syncing).toMatchObject({ error: expect.stringContaining('云端配置已变更') });
    }
    expect((await readVault()).map(entry => entry.id)).toEqual(['one']);
    expect(local.has('cloudBackupLastPulledETag')).toBe(false);
  });
  it('pulls and uploads organization with ordinary cloud sync without changing format', async () => {
    const organized = { ...secret, group: '个人', favorite: true, updatedAt: '2030-01-01T00:00:00Z' };
    transport.download.mockResolvedValue({ etag: 'organization-etag', backupData: backup([organized]) });
    transport.upload.mockResolvedValue({ etag: 'next-etag', snapshotKey: 'next-key' });
    expect((await message({ action: 'syncLatestCloudBackup' })).success).toBe(true);
    expect(await readVault()).toMatchObject([organized]);
    const uploaded = transport.upload.mock.calls.at(-1)![0];
    expect(uploaded.formatVersion).toBe(1);
    expect(JSON.parse(await CryptoUtils.decrypt(uploaded.encryptedData, 'password'))).toMatchObject([organized]);
  });
  it('preserves local data and history on a concurrent cloud clear, then reports partial deletion accurately', async () => {
    transport.download.mockResolvedValue({ etag: 'review-etag', backupData: backup([{ ...secret, id: 'remote' }]) });
    transport.versions.mockResolvedValue([{ key: 'history-one' }, { key: 'history-two' }]);
    let preview = await message({ action: 'prepareVaultClear', scope: 'cloud' });
    transport.upload.mockRejectedValue(Object.assign(new Error('concurrent update'), { name: 'CloudBackupConflict' }));
    expect((await message({ action: 'clearVault', token: preview.token, confirmation: 'DELETE CLOUD' })).error).toBe('concurrent update');
    expect((await readVault()).map(entry => entry.id)).toEqual(['one']);
    expect(transport.deleteVersions).not.toHaveBeenCalled();
    preview = await message({ action: 'prepareVaultClear', scope: 'cloud' });
    transport.upload.mockResolvedValue({ etag: 'empty-etag', snapshotKey: 'new-empty' });
    transport.deleteVersions.mockResolvedValue({ deleted: 1, failed: [{ key: 'history-two', error: 'access denied' }] });
    expect(await message({ action: 'clearVault', token: preview.token, confirmation: 'DELETE CLOUD' })).toMatchObject({ success: true, warning: expect.stringContaining('access denied') });
    expect(transport.upload.mock.calls.at(-1)![2]).toBe('review-etag');
    expect(transport.upload.mock.calls.at(-1)![0].sync.tombstones.map((entry: { id: string }) => entry.id).sort()).toEqual(['one', 'remote']);
    expect(await readVault()).toEqual([]);
    expect(transport.deleteVersions.mock.calls[0][0]).toEqual(['history-one', 'history-two']);
    expect(local.get('backupSnapshots')).toMatchObject([{ count: 0 }]);
    transport.download.mockResolvedValue({ etag: 'empty-etag', backupData: backup([]) });
    await message({ action: 'sessionChanged' });
    expect(await message({ action: 'syncLatestCloudBackup' })).toMatchObject({ success: true });
  });
  it('reports success when manual synchronization joins an automatic task that is already current', async () => {
    const timestamp = '2026-10-07T00:00:00Z';
    local.set('backupSnapshots', [{ timestamp, data: backup([secret]) }]);
    local.set('cloudBackupLastLocalTimestamp', timestamp);
    local.set('cloudBackupLastPulledETag', 'current-etag');
    let finishDownload!: (value: unknown) => void;
    transport.download.mockImplementation(() => new Promise((resolve) => { finishDownload = resolve; }));
    await message({ action: 'sessionChanged' });
    await vi.waitFor(() => expect(transport.download).toHaveBeenCalledOnce());
    const manual = message({ action: 'syncLatestCloudBackup' });
    finishDownload({ etag: 'current-etag', backupData: backup([secret]) });
    expect(await manual).toMatchObject({ success: true });
    expect(transport.download).toHaveBeenCalledOnce();
    expect(transport.upload).not.toHaveBeenCalled();
  });
  it('keeps the original local vault on 412 and pauses automatic retries', async () => {
    transport.download.mockResolvedValue({ etag: 'remote-etag', backupData: backup([{ ...secret, id: 'remote', site: 'other.com' }]) });
    transport.upload.mockImplementation(async () => {
      local.set('cloudBackupStatus', { state: 'conflict' });
      throw Object.assign(new Error('conflict'), { name: 'CloudBackupConflict' });
    });
    expect((await message({ action: 'syncLatestCloudBackup' })).error).toBe('conflict');
    expect((await readVault()).map((entry) => entry.id)).toEqual(['one']);
    await message({ action: 'syncLatestCloudBackup' });
    expect(transport.download).toHaveBeenCalledTimes(1);
  });
  it('rejects a comparison after local changes and resolves with its observed ETag', async () => {
    local.set('cloudBackupStatus', { state: 'conflict' });
    transport.download.mockResolvedValue({ etag: 'review-etag', backupData: backup([{ ...secret, id: 'remote', site: 'other.com' }]) });
    const stale = await message({ action: 'compareCloudConflict' });
    await putSecrets([{ ...secret, name: 'changed' }]);
    expect((await message({ action: 'resolveCloudConflict', token: stale.token, choice: 'remote' })).error).toContain('本地数据已变更');
    expect(transport.upload).not.toHaveBeenCalled();
    const fresh = await message({ action: 'compareCloudConflict' });
    expect(JSON.stringify(fresh)).not.toContain(secret.secret);
    transport.upload.mockResolvedValue({ etag: 'new-etag', snapshotKey: 'new-key' });
    expect(await message({ action: 'resolveCloudConflict', token: fresh.token, choice: 'remote' })).toMatchObject({ success: true });
    expect(transport.upload.mock.calls[0][2]).toBe('review-etag');
    expect((await readVault()).map((entry) => entry.id)).toEqual(['remote']);
  });
  it('rejects changed configuration and another 412 without changing local records', async () => {
    local.set('cloudBackupStatus', { state: 'conflict' });
    transport.download.mockResolvedValue({ etag: 'review-etag', backupData: backup([]) });
    const first = await message({ action: 'compareCloudConflict' });
    local.set('encryptedCloudBackupSecrets', 'changed-credentials');
    expect((await message({ action: 'resolveCloudConflict', token: first.token, choice: 'remote' })).error).toContain('配置已变更');
    expect(transport.upload).not.toHaveBeenCalled();
    const second = await message({ action: 'compareCloudConflict' });
    transport.upload.mockRejectedValue(Object.assign(new Error('another conflict'), { name: 'CloudBackupConflict' }));
    expect((await message({ action: 'resolveCloudConflict', token: second.token, choice: 'remote' })).error).toBe('another conflict');
    expect((await readVault()).map((entry) => entry.id)).toEqual(['one']);
  });
  it('keeps the vault and schedules retry after an upload network failure', async () => {
    transport.download.mockResolvedValue({ etag: 'etag', backupData: backup([]) });
    transport.upload.mockRejectedValue(new Error('network unavailable'));
    expect((await message({ action: 'syncLatestCloudBackup' })).error).toBe('network unavailable');
    expect((await readVault()).map((entry) => entry.id)).toEqual(['one']);
    expect(chrome.alarms.create).toHaveBeenCalledWith('openpass-cloud-backup-retry', { delayInMinutes: 5 });
  });
});
