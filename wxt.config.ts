import { defineConfig } from 'wxt';
import UnoCSS from 'unocss/vite';
import { CLOUD_BACKUP_DATA_PERMISSIONS } from './src/utils/cloudPermissions';

export default defineConfig({
  srcDir: 'src',
  manifestVersion: 3,
  imports: {
    dirsScanOptions: {
      // 默认导出会按文件名注册为 crypto，不能遮蔽浏览器 Web Crypto API。
      fileFilter: (file) => !file.replaceAll('\\', '/').endsWith('/utils/crypto.ts')
    }
  },
  vite: () => ({
    plugins: [UnoCSS()]
  }),
  manifest: ({ browser }) => ({
    name: 'OpenPass',
    version: '0.3.4',
    description: '开源的 2FA 认证工具，本地存储密钥，一键生成验证码',
    homepage_url: 'https://github.com/kovawx/openpass',
    permissions: [
      'storage',
      'activeTab',
      'tabs',
      'contextMenus',
      'notifications',
      'alarms'
    ],
    optional_permissions: ['downloads'],
    optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
    ...(browser === 'firefox' && {
      browser_specific_settings: {
        gecko: {
          id: '@openpass.kovawx',
          strict_min_version: '140.0',
          data_collection_permissions: {
            required: ['none'],
            optional: [...CLOUD_BACKUP_DATA_PERMISSIONS]
          }
        }
      }
    }),
    icons: {
      '16': 'icons/icon16.png',
      '48': 'icons/icon48.png',
      '128': 'icons/icon128.png'
    }
  }),
  modules: ['@wxt-dev/module-vue']
});
