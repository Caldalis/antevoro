import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchBuiltinWakes, isBuiltin } from '../src/daemon/wakes.ts';
import { coalesce } from '../src/daemon/triggers.ts';
import { wakeCause } from '../src/daemon/introspection.ts';
import type { Signal, WakeRecord } from '../src/shared/types.ts';

const sig = (type: string, summary = 'x', salience = 1, source = 'perception'): Signal => ({ id: `s-${type}`, ts: new Date().toISOString(), source, type, summary, salience }) as Signal;

test('默认的眼睛：有人单独 @ 你、日程快开始，不靠心智订阅也会叫醒；@所有人、会议开始与结束、新日程、文件改动不叫', () => {
  const m = matchBuiltinWakes([
    sig('lark.mentioned', '黄思源 在「15B 案例视频筹备专项」@你：接模型测试', 2),
    sig('calendar.starting', '「周会」15 分钟后开始（视频会议）'),
    sig('lark.mentioned_all'), sig('meeting.started'), sig('meeting.ended'), sig('calendar.upcoming'), sig('calendar.changed'), sig('fs.userEdited', 'x', 1, 'fs'),
  ]);
  assert.deepEqual(m.map((x) => x.triggerId), ['builtin:lark.mentioned', 'builtin:calendar.starting']);
  assert.ok(m.every((x) => isBuiltin(x.triggerId)));
  assert.match(m[0]!.reason, /@你：接模型测试/);
  assert.match(m[1]!.reason, /15 分钟后开始/);
  assert.equal(coalesce(m)[0]!.urgent, false, '不插队：照普通的排，守卫的每小时上限管着');
});

test('唤醒分类：@ 你与日程快开始各有一类，重启还是 daemon 启动', () => {
  const w = (reason: string[]) => ({ id: 'w', ts: new Date().toISOString(), reason, urgent: false, flags: {}, endedWith: 'sleep' }) as unknown as WakeRecord;
  assert.equal(wakeCause(w(['黄思源 在「15B 案例视频筹备专项」@你：接模型测试'])), '飞书 @ 你');
  assert.equal(wakeCause(w(['「周会」15 分钟后开始（视频会议）'])), '日程快开始');
  assert.equal(wakeCause(w(['daemon 重启了'])), 'daemon 启动');
  assert.equal(wakeCause(w(['用户说了一句话：你好'])), '用户说话');
});
