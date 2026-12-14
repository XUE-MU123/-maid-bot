import type { Page } from '@playwright/test';

export async function navigateFeature(page: Page, name: RegExp) {
  const menu = page.getByRole('button', { name: '打开导航' });
  const nav = page.getByRole('navigation', { name: '主导航' });
  await menu.or(nav).first().waitFor({ state: 'visible' });
  if (await menu.isVisible()) await menu.click();
  await nav.getByRole('button', { name }).click();
  await page.getByRole('dialog', { name: '女仆大总管' }).waitFor({ state: 'hidden' });
}
