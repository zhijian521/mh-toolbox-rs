import { restoreCloudAtStartup } from './auto-sync';
import { importLegacyOnStartup } from './legacy-startup';

/** 两种界面都在读账本前完成旧版导入和启动拉取。 */
export async function prepareLedgerStartup() {
    const notice = await importLegacyOnStartup();
    await restoreCloudAtStartup();
    return notice;
}
