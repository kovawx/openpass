export const CLOUD_BACKUP_DATA_PERMISSIONS = ['authenticationInfo', 'personallyIdentifyingInfo'] as const;

export function cloudBackupPermissions(origins: string[]) {
  return import.meta.env.FIREFOX
    ? { origins, data_collection: [...CLOUD_BACKUP_DATA_PERMISSIONS] }
    : { origins };
}
