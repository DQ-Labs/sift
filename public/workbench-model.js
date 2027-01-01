// Pure workbench helpers, kept DOM-free so node --test can cover them.
import { clampVariety } from './harmony.js';
import { defaultTiming } from './timing.js';

const varietyNames = ['Safe', 'Close', 'Balanced', 'Adventurous', 'Wild'];

export function varietyLabel(value) {
  const step = Math.min(varietyNames.length - 1, Math.floor(clampVariety(value) * varietyNames.length));
  return varietyNames[step];
}

const pad = number => String(number).padStart(2, '0');

// "Mix export · 2026-10-26 14:03:05", in local time, for automatic sets.
// How a layer sits against the session when their tempos are octaves apart.
// `octaves` comes from renderPlan(): 1 when the session is twice as fast.
export function tempoFeel(octaves) {
  if (!octaves) return '';
  const factor = 2 ** Math.abs(octaves);
  if (octaves > 0) return factor === 2 ? 'half-time' : `1/${factor} time`;
  return factor === 2 ? 'double-time' : `${factor}× time`;
}

export function timestampedSetName(date, kind) {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${kind} · ${day} ${time}`;
}

export function findSetByName(sets, name) {
  const wanted = name.trim().toLocaleLowerCase();
  return sets.find(set => set.name.trim().toLocaleLowerCase() === wanted) || null;
}

// A prefetched reroll candidate stays valid while everything that fed
// chooseCombination is unchanged. Volume, mute and solo do not affect it.
export function candidateContext({ source, settings, variety, tracks, recent = [] }, index) {
  const layers = tracks.map(track => [track.id, track.type, track.locked]);
  return JSON.stringify([source || '', settings.tempo, settings.sync, settings.key, clampVariety(variety), layers, recent, index]);
}

// How an audition is matched to the session, for the preview line: the
// session tempo (with its half- or double-time feel) and the pitch shift.
export function matchText(plan, settings) {
  const parts = [];
  if (Math.abs(plan.rate - 1) > .000001 || plan.octaves) {
    const feel = tempoFeel(plan.octaves);
    parts.push(`${settings.tempo} BPM${feel ? ` ${feel}` : ''}`);
  }
  if (plan.semitones) parts.push(`${plan.semitones > 0 ? '+' : ''}${plan.semitones} st${plan.outputKey ? ` to ${plan.outputKey}` : ''}`);
  return parts.length ? `playing at ${parts.join(', ')}` : 'playing as recorded';
}

// ---- Bar-aligned swaps ------------------------------------------------------

// The cycle is four bars of 4/4, so a bar is a quarter of it.
const cycleBars = 4;

// Time, measured from the mix start, of the first bar line at least `lead`
// seconds after `elapsed`. The lead leaves Web Audio time to schedule.
export function nextBarTime(elapsed, cycleSeconds, lead = .05) {
  const bar = cycleSeconds / cycleBars;
  const bars = Math.ceil((Math.max(0, elapsed) + lead) / bar - 1e-9);
  return bars * bar;
}

// Where, inside a looping cycle, playback is at `time` after the mix start.
export function cycleOffset(time, cycleSeconds) {
  const offset = time % cycleSeconds;
  // Rounding can leave a value a hair under a full cycle; that is the start.
  return cycleSeconds - offset < 1e-6 ? 0 : offset;
}

// The layers whose sample or timing differs between two workbench states.
export function changedLayers(before, after) {
  const indices = [];
  for (let index = 0; index < after.length; index++) {
    const previous = before[index];
    const next = after[index];
    if (!previous || previous.id !== next.id || JSON.stringify(previous.timing) !== JSON.stringify(next.timing)) indices.push(index);
  }
  return indices;
}

// ---- Roll history -------------------------------------------------------------
// Each roll keeps only what decides which audio a layer plays: its sample,
// type and timing. Levels, mute, solo and locks stay with the live layers.
// A history is { rolls: [{ number, layers }], index, count }: `index` is the
// roll on the workbench (-1 for none) and `count` numbers the next roll, so
// numbers stay put when the oldest rolls fall off the end.

export const rollLimit = 20;

export const emptyRollHistory = () => ({ rolls: [], index: -1, count: 0 });

const rollLayers = tracks => tracks.map(({ id, type, timing }) => ({
  id: id ?? null,
  type,
  timing: timing ? structuredClone(timing) : defaultTiming()
}));

const sameLayers = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Adds `tracks` as the newest roll, unless it is the roll already selected
// or an empty workbench.
export function rememberRoll(history, tracks, limit = rollLimit) {
  const layers = rollLayers(tracks);
  if (!layers.some(layer => layer.id)) return history;
  const selected = history.rolls[history.index];
  if (selected && sameLayers(selected.layers, layers)) return history;
  const count = history.count + 1;
  const rolls = [...history.rolls, { number: count, layers }].slice(-limit);
  return { rolls, index: rolls.length - 1, count };
}

// Every sample in the history, newest roll first, for rerolls to steer around.
export function recentSamples(history) {
  const ids = [...history.rolls].reverse().flatMap(roll => roll.layers.map(layer => layer.id));
  return [...new Set(ids.filter(Boolean))];
}

// The workbench after going back to `roll`. Locked layers keep their sample,
// as they do on a reroll.
export function restoreRoll(tracks, roll) {
  return tracks.map((track, index) => {
    const layer = roll.layers[index];
    if (!layer || track.locked) return track;
    return { ...track, id: layer.id, type: layer.type, timing: structuredClone(layer.timing) };
  });
}

// Empties the layers whose sample `isGone` in every roll, for example when
// their source is removed. Rolls left with no sample at all are dropped.
export function forgetInRolls(history, isGone) {
  const selected = history.rolls[history.index];
  const rolls = [];
  let index = -1;
  for (const roll of history.rolls) {
    const layers = roll.layers.map(layer => layer.id && isGone(layer.id) ? { ...layer, id: null } : layer);
    if (!layers.some(layer => layer.id)) continue;
    if (roll === selected) index = rolls.length;
    rolls.push({ ...roll, layers });
  }
  return { ...history, rolls, index };
}

// Places a sample on the workbench: an empty unlocked layer first, then an
// unlocked layer of the same type, then any unlocked layer.
export function layerForSample(tracks, sample) {
  const open = (test) => tracks.findIndex(track => !track.locked && test(track));
  let index = open(track => !track.id);
  if (index < 0) index = open(track => track.type === sample.type);
  if (index < 0) index = open(() => true);
  return index;
}
