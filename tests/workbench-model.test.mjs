import test from 'node:test';
import assert from 'node:assert/strict';
import {
  candidateContext, changedLayers, cycleOffset, emptyRollHistory, findSetByName, forgetInRolls, layerForSample,
  matchText, nextBarTime, recentSamples, rememberRoll, restoreRoll, rollLimit, timestampedSetName, varietyLabel
} from '../public/workbench-model.js';

test('variety labels cover the whole range and tolerate bad values', () => {
  assert.deepEqual([0, .25, .5, .75, 1].map(varietyLabel), ['Safe', 'Close', 'Balanced', 'Adventurous', 'Wild']);
  assert.equal(varietyLabel(undefined), 'Balanced');
  assert.equal(varietyLabel(7), 'Wild');
});

test('automatic set names are local timestamps and fit the 100-character limit', () => {
  const name = timestampedSetName(new Date(2026, 0, 5, 9, 3, 7), 'Mix export');
  assert.equal(name, 'Mix export · 2026-01-05 09:03:07');
  assert.ok(name.length <= 100);
});

test('set overwrite detection ignores case and surrounding spaces', () => {
  const sets = [{ id: 'a', name: 'Late Night ' }];
  assert.equal(findSetByName(sets, ' late night')?.id, 'a');
  assert.equal(findSetByName(sets, 'Early'), null);
});

test('prefetched candidates expire when anything that feeds the choice changes', () => {
  const base = { source: null, settings: { tempo: 92, sync: true, key: 'A min' }, variety: .5, tracks: [{ id: 'a', type: 'Bass', locked: false, volume: .5 }] };
  const context = candidateContext(base, 0);
  assert.equal(candidateContext({ ...base, source: '' }, 0), context);
  assert.equal(candidateContext({ ...base, tracks: [{ ...base.tracks[0], volume: .9, mute: true }] }, 0), context, 'levels do not matter');
  for (const changed of [
    { ...base, settings: { ...base.settings, tempo: 93 } },
    { ...base, variety: .6 },
    { ...base, source: 'demo' },
    { ...base, recent: ['b'] },
    { ...base, tracks: [{ ...base.tracks[0], locked: true }] }
  ]) assert.notEqual(candidateContext(changed, 0), context);
  assert.notEqual(candidateContext(base, 1), context);
});

test('recent samples are listed once each, newest roll first', () => {
  const layer = id => ({ id, type: 'Bass' });
  assert.deepEqual(recentSamples(emptyRollHistory()), []);
  let history = emptyRollHistory();
  for (const ids of [['a', 'x'], ['b', 'x'], ['a', null], ['c', 'y']]) history = rememberRoll(history, ids.map(layer));
  assert.deepEqual(recentSamples(history), ['c', 'y', 'a', 'b', 'x']);
});

test('added samples fill an empty layer, then a same-type layer, never a locked one', () => {
  const tracks = [{ type: 'Drums', id: 'x', locked: true }, { type: 'Bass', id: 'y' }, { type: 'Melodic', id: null }];
  assert.equal(layerForSample(tracks, { type: 'Bass' }), 2);
  tracks[2].id = 'z';
  assert.equal(layerForSample(tracks, { type: 'Melodic' }), 2);
  assert.equal(layerForSample(tracks, { type: 'Drums' }), 1);
  assert.equal(layerForSample([{ locked: true }], { type: 'Bass' }), -1);
});

test('swaps land on the next bar line, leaving time to schedule', () => {
  // 120 BPM: a four-bar cycle of 8 seconds, so 2-second bars.
  assert.equal(nextBarTime(0, 8), 2);
  assert.equal(nextBarTime(.5, 8), 2);
  assert.equal(nextBarTime(1.99, 8), 4, 'too close to the bar line, so the one after');
  assert.equal(nextBarTime(7.5, 8), 8);
  assert.equal(nextBarTime(13, 8), 14, 'keeps counting past the first cycle');
  assert.equal(nextBarTime(-.03, 8), 2, 'a mix still starting counts from its start');
});

test('cycle offsets wrap at the cycle length', () => {
  assert.equal(cycleOffset(2, 8), 2);
  assert.equal(cycleOffset(8, 8), 0);
  assert.equal(cycleOffset(14, 8), 6);
  assert.equal(cycleOffset(8 * 3 - 1e-9, 8), 0, 'rounding just under a cycle is its start');
});

test('changed layers are those whose sample or timing differs', () => {
  const timing = { offset: null, repeat: 'auto', start: 'beat' };
  const before = [{ id: 'a', timing }, { id: 'b', timing }, { id: null, timing }];
  const after = [{ id: 'a', timing, volume: .2, mute: true }, { id: 'c', timing }, { id: 'd', timing }];
  assert.deepEqual(changedLayers(before, after), [1, 2]);
  assert.deepEqual(changedLayers(before, [before[0], { id: 'b', timing: { ...timing, offset: 1 } }, before[2]]), [1]);
});

const layer = (id, type = 'Bass') => ({ id, type, timing: { offset: null, repeat: 'auto', start: 'beat' }, volume: .5, locked: false });

test('the roll history records distinct rolls with stable numbers', () => {
  let history = emptyRollHistory();
  history = rememberRoll(history, [layer(null), layer(null)]);
  assert.equal(history.rolls.length, 0, 'an empty workbench is not a roll');
  history = rememberRoll(history, [layer('a'), layer('b')]);
  history = rememberRoll(history, [{ ...layer('a'), volume: .9 }, layer('b')]);
  assert.equal(history.rolls.length, 1, 'levels do not make a new roll');
  history = rememberRoll(history, [layer('a'), layer('c')]);
  assert.deepEqual(history.rolls.map(roll => roll.number), [1, 2]);
  assert.equal(history.index, 1);
  assert.deepEqual(history.rolls[1].layers.map(item => item.id), ['a', 'c']);
  assert.equal('volume' in history.rolls[1].layers[0], false);
});

test('the roll history keeps the last rolls and their numbers', () => {
  let history = emptyRollHistory();
  for (let n = 0; n < rollLimit + 5; n++) history = rememberRoll(history, [layer(`s${n}`)]);
  assert.equal(history.rolls.length, rollLimit);
  assert.equal(history.rolls[0].number, 6);
  assert.equal(history.rolls.at(-1).number, rollLimit + 5);
  assert.equal(history.index, rollLimit - 1);
});

test('going back to the selected roll adds nothing; a changed workbench is added', () => {
  let history = emptyRollHistory();
  history = rememberRoll(history, [layer('a')]);
  history = rememberRoll(history, [layer('b')]);
  history = { ...history, index: 0 };
  assert.equal(rememberRoll(history, [layer('a')]), history);
  const added = rememberRoll(history, [layer('z')]);
  assert.deepEqual(added.rolls.map(roll => roll.number), [1, 2, 3]);
  assert.equal(added.index, 2);
});

test('restoring a roll keeps locked layers and live levels', () => {
  const roll = { number: 1, layers: [layer('a', 'Drums'), layer('b'), layer(null, 'Melodic')] };
  const tracks = [
    { ...layer('x', 'Drums'), locked: true },
    { ...layer('y'), volume: .8, mute: true },
    { ...layer('z', 'Melodic'), timing: { offset: 2, repeat: 'bar', start: 'beat' } }
  ];
  const restored = restoreRoll(tracks, roll);
  assert.equal(restored[0], tracks[0]);
  assert.deepEqual([restored[1].id, restored[1].volume, restored[1].mute], ['b', .8, true]);
  assert.equal(restored[2].id, null);
  assert.deepEqual(restored[2].timing, { offset: null, repeat: 'auto', start: 'beat' });
  restored[1].timing.offset = 9;
  assert.equal(roll.layers[1].timing.offset, null, 'the stored roll is not shared');
});

test('forgetting samples empties them in every roll and drops empty rolls', () => {
  let history = emptyRollHistory();
  history = rememberRoll(history, [layer('gone')]);
  history = rememberRoll(history, [layer('gone'), layer('kept')]);
  history = rememberRoll(history, [layer('other')]);
  history = { ...history, index: 1 };
  const result = forgetInRolls(history, id => id === 'gone');
  assert.deepEqual(result.rolls.map(roll => roll.number), [2, 3]);
  assert.deepEqual(result.rolls[0].layers.map(item => item.id), [null, 'kept']);
  assert.equal(result.index, 0, 'the selected roll stays selected');
  assert.equal(result.count, 3);
});

test('the preview line says how an audition is matched', () => {
  const settings = { tempo: 120 };
  assert.equal(matchText({ rate: 120 / 92, octaves: 0, semitones: -5, outputKey: 'E min' }, settings), 'playing at 120 BPM, -5 st to E min');
  assert.equal(matchText({ rate: 1, octaves: 0, semitones: 3, outputKey: 'C min' }, settings), 'playing at +3 st to C min');
  assert.equal(matchText({ rate: 1, octaves: 1, semitones: 0, outputKey: null }, settings), 'playing at 120 BPM half-time');
  assert.equal(matchText({ rate: 1, octaves: 0, semitones: 0 }, settings), 'playing as recorded');
});
