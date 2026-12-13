#!/usr/bin/env node
'use strict';

const assert = require('assert');
const acceptance = require('./browser_acceptance.cjs');

assert.deepStrictEqual(acceptance.parseSizes('1280x720,1366x768,1920x1080'), [
  {width: 1280, height: 720},
  {width: 1366, height: 768},
  {width: 1920, height: 1080},
]);
assert.deepStrictEqual(acceptance.parseSizes('bad'), [
  {width: 1280, height: 720},
  {width: 1366, height: 768},
  {width: 1920, height: 1080},
]);
assert.strictEqual(acceptance.closeEnough(10, 11, 1), true);
assert.strictEqual(acceptance.closeEnough(10, 12, 1), false);

const state = acceptance.syntheticState({tasks: [], practical: {}});
assert.ok(Array.isArray(state.tasks));
assert.strictEqual(state.tasks[0].task_id, 'T-ACCEPT-CURRENT');
assert.strictEqual(state.tasks[1].task_id, 'T-ACCEPT-OLD');
assert.strictEqual(state.task_scope.task_id, 'T-ACCEPT-CURRENT');
assert.strictEqual(state.practical.cost.by_task['T-ACCEPT-CURRENT'].cost.quality, 'measured');

console.log('browser_acceptance_unit ok');