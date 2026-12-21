import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fmtQuotaDay,
  fmtQuotaRelative,
  groupQuotaPackages,
  localDayStart,
  parseQuotaExpiryMs,
  quotaDaysUntil,
  quotaPct,
  quotaQty,
  quotaTone,
} from './quota-packages.mjs';

test('parseQuotaExpiryMs：支持墙钟串、ISO 与无效输入', () => {
  const msWall = parseQuotaExpiryMs('2027-01-15 23:59:59');
  assert.ok(msWall > 0);
  const d = new Date(msWall);
  assert.equal(d.getFullYear(), 2027);
  assert.equal(d.getMonth(), 0);
  assert.equal(d.getDate(), 15);

  assert.ok(parseQuotaExpiryMs('2027-01-16T08:00:00Z') > 0);
  assert.equal(parseQuotaExpiryMs(''), 0);
  assert.equal(parseQuotaExpiryMs(null), 0);
  assert.equal(parseQuotaExpiryMs('not-a-date'), 0);
});

test('quotaDaysUntil / fmtQuotaDay / fmtQuotaRelative：按本地日历日算天数与格式', () => {
  const now = new Date(2026, 11, 21, 14, 0, 0).getTime();
  assert.equal(localDayStart(now), new Date(2026, 11, 21, 0, 0, 0).getTime());

  const todayEnd = new Date(2026, 11, 21, 23, 59, 0).getTime();
  const tomorrowMorning = new Date(2026, 11, 22, 1, 0, 0).getTime();
  const crossYear = new Date(2027, 0, 15, 12, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 20, 10, 0, 0).getTime();

  assert.equal(quotaDaysUntil(todayEnd, now), 0);
  assert.equal(quotaDaysUntil(tomorrowMorning, now), 1);
  assert.equal(quotaDaysUntil(yesterday, now), -1);
  assert.equal(quotaDaysUntil(0, now), null);

  assert.equal(fmtQuotaDay(todayEnd, now), '12-21');
  assert.equal(fmtQuotaDay(crossYear, now), '2027-01-15');
  assert.equal(fmtQuotaRelative(0), '今天');
  assert.equal(fmtQuotaRelative(1, true), 'tomorrow');
  assert.equal(fmtQuotaRelative(5), '5 天后');
  assert.equal(fmtQuotaRelative(-2, true), 'expired');
});

test('quotaQty / quotaPct / quotaTone：小数截断与警示档位', () => {
  assert.equal(quotaQty(372.32), '372.32');
  assert.equal(quotaQty(0.0004), '<0.001');
  assert.equal(quotaQty(Number.NaN), '—');
  assert.equal(quotaPct(50, 200), 25);
  assert.equal(quotaPct(300, 200), 100);
  assert.equal(quotaPct(10, 0), 0);
  assert.equal(quotaTone(5, 100), 'bad');
  assert.equal(quotaTone(25, 100), 'warn');
  assert.equal(quotaTone(80, 100), 'ok');
});

test('groupQuotaPackages：同类多笔聚合、月包区分与最近到期排序（对齐插件截图口径）', () => {
  const packages = [
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-18 00:00:00' },
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-16 00:00:00' },
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-17 00:00:00' },
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-19 00:00:00' },
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-20 00:00:00' },
    { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: '2027-01-20 00:00:00' },
    { name: 'Buddy AI个人拉新权益包', remain: 372.32, size: 1500, monthly: false, expiresAt: '2027-01-15 00:00:00' },
    { name: 'Buddy AI个人体验版', remain: 0, size: 500, monthly: true, expiresAt: '2026-12-31 23:59:59' },
    { name: 'Buddy AI个人体验版', remain: 20, size: 100, monthly: false, expiresAt: '2027-02-01 00:00:00' },
  ];

  const groups = groupQuotaPackages(packages);
  assert.equal(groups.length, 4, '月包与非月包即使同名也必须分开分组');

  assert.equal(groups[0].name, 'Buddy AI个人体验版');
  assert.equal(groups[0].monthly, true);
  assert.equal(groups[0].remain, 0);
  assert.equal(groups[0].size, 500);

  assert.equal(groups[1].name, 'Buddy AI个人拉新权益包');
  assert.equal(Math.round(groups[1].remain * 100) / 100, 372.32);

  assert.equal(groups[2].name, 'Buddy AI个人国内运营裂变包');
  assert.equal(groups[2].count, 6);
  assert.equal(groups[2].remain, 600);
  assert.equal(groups[2].size, 600);
  assert.equal(groups[2].nearest?.expiresAt, '2027-01-16 00:00:00');
  assert.equal(groups[2].expiries.length, 5, '同日两笔应合并为 1 批次并记录 count=2');
  assert.equal(groups[2].expiries[4].count, 2);
  assert.equal(groups[2].expiries[4].remain, 200);

  assert.equal(groups[3].name, 'Buddy AI个人体验版');
  assert.equal(groups[3].monthly, false);
});
