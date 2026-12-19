import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairToolPairing } from '../lib/workbuddy-import.mjs';

test('repairToolPairing：重复 callId 的改名按 dup 游标递增，结果按队列顺序配对', () => {
  const msgs = [
    { kind: 'user', text: 'go' },
    { kind: 'tool_call', callId: 'dup', name: 'a', args: '{}' },
    { kind: 'tool_result', callId: 'dup', text: 'r1' },
    { kind: 'tool_call', callId: 'dup', name: 'b', args: '{}' },
    { kind: 'tool_result', callId: 'dup', text: 'r2' },
    { kind: 'tool_call', callId: 'dup', name: 'c', args: '{}' },
    { kind: 'tool_result', callId: 'dup', text: 'r3' },
  ];
  const out = repairToolPairing(msgs);
  const calls = out.msgs.filter((m) => m.kind === 'tool_call');
  const results = out.msgs.filter((m) => m.kind === 'tool_result');
  assert.deepEqual(calls.map((m) => m.callId), ['dup', 'dup__dup1', 'dup__dup2']);
  assert.deepEqual(results.map((m) => m.callId), ['dup', 'dup__dup1', 'dup__dup2']);
  assert.equal(out.stats.duplicateCalls, 2);
  assert.equal(out.stats.orphanResults, 0);
  assert.equal(out.syntheticCallIds.size, 0);
});

test('repairToolPairing：已占用的 __dupN 会被跳过，不覆盖已有 id', () => {
  const msgs = [
    { kind: 'user', text: 'go' },
    { kind: 'tool_call', callId: 'call', name: 'a', args: '{}' },
    { kind: 'tool_call', callId: 'call__dup1', name: 'b', args: '{}' },
    { kind: 'tool_call', callId: 'call', name: 'c', args: '{}' },
  ];
  const out = repairToolPairing(msgs);
  const calls = out.msgs.filter((m) => m.kind === 'tool_call');
  assert.deepEqual(calls.map((m) => m.callId), ['call', 'call__dup1', 'call__dup2']);
  assert.deepEqual([...out.syntheticCallIds].sort(), ['call', 'call__dup1', 'call__dup2']);
  assert.equal(out.stats.syntheticResults, 3);
});

test('repairToolPairing：user 边界清空待配对调用，无主结果统计为孤儿', () => {
  const msgs = [
    { kind: 'user', text: 'one' },
    { kind: 'tool_call', callId: 'x', name: 'a', args: '{}' },
    { kind: 'user', text: 'two' },
    { kind: 'tool_result', callId: 'x', text: 'late' },
  ];
  const out = repairToolPairing(msgs);
  assert.equal(out.stats.orphanResults, 1);
  assert.deepEqual([...out.syntheticCallIds], ['x']);
});
