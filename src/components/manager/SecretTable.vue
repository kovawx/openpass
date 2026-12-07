<script setup lang="ts">
import { ref, shallowRef, computed, onMounted, onUnmounted, watch } from 'vue';
import { useSecretStore, type Secret } from '@/stores/secrets';
import { useAuthStore } from '@/stores/auth';
import { TOTP } from '@/utils/totp';
import { generateOtp } from '@/utils/otp';
import { showToast } from '@/utils/ui';
import { getAccountGroups } from '@/utils/accountOrganization';
import AccountFilters from '@/components/AccountFilters.vue';
import FavoriteButton from '@/components/FavoriteButton.vue';

interface Props {
  selectedIndex?: number;
}

interface Emits {
  (e: 'add'): void;
  (e: 'import'): void;
  (e: 'edit', secret: Secret): void;
  (e: 'delete', secret: Secret): void;
}

const secretStore = useSecretStore();
const authStore = useAuthStore();
withDefaults(defineProps<Props>(), {
  selectedIndex: -1
});
const emit = defineEmits<Emits>();
const groups = computed(() => getAccountGroups(secretStore.secrets));
const filteredSecrets = computed(() => secretStore.filteredSecrets);
const organizing = ref(false);
const visibleIds = shallowRef<Set<string> | null>(typeof IntersectionObserver === 'function' ? new Set() : null);
const previewRows = new Map<string, HTMLElement>();
const visibleAccounts = computed(() => {
  const ids = visibleIds.value;
  return ids ? filteredSecrets.value.filter(account => ids.has(account.id)) : filteredSecrets.value;
});
let previewObserver: IntersectionObserver | undefined;

function observePreviewRow(id: string, element: unknown) {
  if (!visibleIds.value) return;
  const oldRow = previewRows.get(id);
  if (oldRow === element) return;
  if (oldRow) previewObserver?.unobserve(oldRow);
  if (element instanceof HTMLElement) {
    previewRows.set(id, element);
    previewObserver?.observe(element);
  } else {
    previewRows.delete(id);
    if (visibleIds.value.has(id)) {
      const next = new Set(visibleIds.value);
      next.delete(id);
      visibleIds.value = next;
    }
  }
}

async function toggleFavorite(secret: Secret) {
  if (organizing.value) return;
  organizing.value = true;
  try { await secretStore.toggleFavorite(secret); }
  catch (error) { showToast((error as Error).message, 'error'); }
  finally { organizing.value = false; }
}

async function deleteGroup(group: string) {
  if (organizing.value || !confirm(`删除分组“${group}”？组内账户将保留并移至未分组。`)) return;
  organizing.value = true;
  try { await secretStore.deleteGroup(group); }
  catch (error) { showToast((error as Error).message, 'error'); }
  finally { organizing.value = false; }
}

interface CodePreview {
  account: Secret;
  step: number;
  code: string;
  remaining: number;
}

const codeData = shallowRef<Record<string, CodePreview>>(Object.create(null));
let refreshTimer: number | undefined;

function refreshCodes() {
  window.clearTimeout(refreshTimer);
  const next: Record<string, CodePreview> = Object.create(null);
  const now = Date.now();
  if (document.visibilityState === 'visible' && (authStore.expiresAt ?? 0) > now && visibleAccounts.value.length) {
    const seconds = Math.floor(now / 1000);
    let hasTotp = false;
    for (const account of visibleAccounts.value) {
      const isHotp = account.type === 'hotp';
      const period = account.period ?? 30;
      const step = isHotp ? account.counter ?? 0 : Math.floor(seconds / period);
      const remaining = isHotp ? 0 : period - seconds % period;
      const previous = codeData.value[account.id];
      hasTotp ||= !isHotp;
      if (previous?.account === account && previous.step === step) {
        next[account.id] = previous.remaining === remaining ? previous : { ...previous, remaining };
      } else {
        let code = '';
        try { code = TOTP.formatCode(generateOtp(account.secret, account, now).code); }
        catch { /* A bad record must not prevent the other previews from loading. */ }
        next[account.id] = { account, step, code, remaining };
      }
    }
    if (hasTotp) refreshTimer = window.setTimeout(refreshCodes, Math.max(1, (seconds + 1) * 1000 - Date.now()));
  }
  codeData.value = next;
}

watch([visibleAccounts, () => authStore.expiresAt], refreshCodes);
onMounted(() => {
  if (visibleIds.value) {
    previewObserver = new IntersectionObserver(entries => {
      const next = new Set(visibleIds.value);
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.previewAccount;
        if (!id || previewRows.get(id) !== entry.target) continue;
        if (entry.isIntersecting) next.add(id);
        else next.delete(id);
      }
      visibleIds.value = next;
    });
    previewRows.forEach(row => previewObserver?.observe(row));
  }
  refreshCodes();
  document.addEventListener('visibilitychange', refreshCodes);
});
onUnmounted(() => {
  previewObserver?.disconnect();
  window.clearTimeout(refreshTimer);
  document.removeEventListener('visibilitychange', refreshCodes);
});

async function copyCode(secret: Secret) {
  try {
    const result = await TOTP.generateCode(secret, 6, {}, true);
    await TOTP.copyToClipboard(result.code);
    showToast('验证码已复制', 'success');
  } catch (error) { showToast((error as Error).message, 'error'); }
}

function getProgressClass(remaining: number): string {
  if (remaining <= 5) return 'text-red-600';
  if (remaining <= 10) return 'text-yellow-600';
  return 'text-green-600';
}

// 点击名称/站点：在新标签页打开目标站点（无协议时补 https://）
function openSite(site: string) {
  const trimmed = (site || '').trim();
  if (!trimmed) return;
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  chrome.tabs.create({ url });
}
</script>

<template>
  <div>
    <!-- Header -->
    <div class="flex items-center justify-between mb-6">
      <h2 class="text-2xl font-bold text-gray-900">密钥管理</h2>
      <div class="flex flex-wrap justify-end gap-2">
        <button class="btn-secondary" :disabled="secretStore.loading" @click="emit('import')">
          导入验证器
        </button>
        <button class="btn-primary" :disabled="secretStore.loading" @click="emit('add')">
          <svg class="w-4 h-4 mr-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          添加密钥
        </button>
      </div>
    </div>

    <!-- Search -->
    <div class="mb-4">
      <input
        v-model="secretStore.searchQuery"
        data-account-search
        placeholder="搜索站点、名称或分组..."
        class="input"
      />
    </div>

    <AccountFilters
      v-model:group="secretStore.selectedGroup"
      v-model:favorites-only="secretStore.favoritesOnly"
      :groups="groups"
      :disabled="organizing"
      class="mb-4"
      @delete-group="deleteGroup"
    />

    <!-- Table -->
    <div class="bg-white rounded-lg shadow overflow-x-auto">
      <table class="min-w-full table-fixed divide-y divide-gray-200">
        <colgroup>
          <col class="w-1/4" />
          <col class="w-2/5" />
          <col class="w-32" />
          <col class="w-28" />
        </colgroup>
        <thead class="bg-gray-50">
          <tr>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">名称</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">站点</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">验证码</th>
            <th class="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">操作</th>
          </tr>
        </thead>
        <tbody class="bg-white divide-y divide-gray-200">
          <tr v-if="filteredSecrets.length === 0">
            <td colspan="4" class="px-6 py-12 text-center text-gray-500">
              <svg class="mx-auto w-12 h-12 mb-3 text-gray-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <p>{{ secretStore.loading ? '正在加载密钥…' : secretStore.secrets.length ? '未找到匹配结果' : '暂无密钥' }}</p>
              <button v-if="!secretStore.loading && !secretStore.secrets.length" class="mt-3 text-primary-600 hover:text-primary-700 text-sm font-medium" @click="emit('add')">
                添加第一个密钥 →
              </button>
            </td>
          </tr>
          <tr
            v-for="(secret, index) in filteredSecrets"
            :key="secret.id"
            :ref="element => observePreviewRow(secret.id, element)"
            v-memo="[secret, index === selectedIndex, organizing, codeData[secret.id]]"
            :data-preview-account="secret.id"
            class="cursor-pointer transition-colors"
            :class="index === selectedIndex ? 'bg-primary-50 ring-1 ring-inset ring-primary-200' : 'hover:bg-gray-50'"
          >
            <td class="px-6 py-4 max-w-0">
              <div class="flex items-center gap-1">
                <FavoriteButton :favorite="secret.favorite" :disabled="organizing" @toggle="toggleFavorite(secret)" />
                <div class="min-w-0 flex-1">
                  <div
                    class="text-sm font-medium text-gray-900 truncate cursor-pointer hover:text-primary-600 transition-colors"
                    :title="secret.name || '未命名'"
                    @click="openSite(secret.site)"
                  >{{ secret.name || '未命名' }}</div>
                  <div class="text-xs text-gray-400 truncate" :title="secret.group || '未分组'">{{ secret.group || '未分组' }}</div>
                </div>
              </div>
            </td>
            <td class="px-6 py-4 max-w-0">
              <div
                class="text-sm text-gray-500 truncate cursor-pointer hover:text-primary-600 transition-colors"
                :title="secret.site"
                @click="openSite(secret.site)"
              >{{ secret.site }}</div>
            </td>
            <td class="px-6 py-4">
              <div v-if="codeData[secret.id]?.code" class="flex items-center space-x-2">
                <span
                  class="text-lg font-mono font-semibold cursor-pointer hover:text-primary-600 transition-colors"
                  title="点击复制验证码"
                  @click="copyCode(secret)"
                >
                  {{ codeData[secret.id].code }}
                </span>
                <span
                  class="text-xs font-mono"
                  :class="secret.type === 'hotp' ? 'text-gray-500' : getProgressClass(codeData[secret.id].remaining)"
                >
                  {{ secret.type === 'hotp' ? `HOTP · ${secret.counter ?? 0}` : `${codeData[secret.id].remaining}s` }}
                </span>
              </div>
              <div v-else class="text-sm text-gray-400">{{ codeData[secret.id] ? '不可用' : '—' }}</div>
            </td>
            <td class="px-6 py-4 text-right">
              <div class="flex items-center justify-end space-x-2">
                <button
                  class="text-gray-400 hover:text-primary-600 transition-colors"
                  title="复制验证码"
                  @click="copyCode(secret)"
                >
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
                <button
                  class="text-gray-400 hover:text-blue-600 transition-colors"
                  title="编辑"
                  @click="emit('edit', secret)"
                >
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                  </svg>
                </button>
                <button
                  class="text-gray-400 hover:text-red-600 transition-colors"
                  title="删除"
                  @click="emit('delete', secret)"
                >
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
