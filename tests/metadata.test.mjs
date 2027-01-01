import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { effectiveMetadata, classification, refreshSampleMetadata } from '../lib/metadata.mjs';
import { loopBars, needsReview } from '../public/harmony.js';

test('explicit pack labels survive conflicting estimates, manual choices survive reanalysis',()=>{
  const sample={filename:'Cymatics - Carota Drum Loop - 140 BPM.wav',analysis:{status:'done',bpm:92.6,key:null}};
  let m=effectiveMetadata(sample);
  assert.equal(m.bpm,140);assert.equal(m.bpmSource,'filename');assert.equal(m.conflicts.bpm.estimate,92.6);assert.equal(m.conflicts.bpm.resolved,false);
  sample.overrides={bpm:92.6,key:null};sample.analysis.bpm=70;m=effectiveMetadata(sample);
  assert.equal(m.bpm,92.6);assert.equal(m.conflicts.bpm.resolved,true);assert.equal(m.conflicts.bpm.kind,'half-double');
  sample.overrides={bpm:null,key:null};assert.equal(effectiveMetadata(sample).bpm,null);
  delete sample.overrides;assert.equal(effectiveMetadata(sample).bpm,140);
});
test('small tempo drift and enharmonic spelling are not recorded; relative keys are',()=>{
  const sample={filename:'Intro - 95 BPM D# Maj.wav',analysis:{status:'done',bpm:95.8,key:'Eb maj'}};
  assert.deepEqual(effectiveMetadata(sample).conflicts,{});assert.equal(effectiveMetadata(sample).key,'D# maj');
  sample.filename='Omega Vocal Chop 17 - 125 BPM E Min.wav';sample.analysis={status:'done',bpm:83.4,key:'G maj'};
  const m=effectiveMetadata(sample);assert.equal(m.bpm,125);assert.equal(m.key,'E min');assert.equal(m.conflicts.key.kind,'relative-key');
});
test('only a disagreement that changes how a sample fits needs review', () => {
  const conflicts = (bpm, key) => effectiveMetadata({ filename: 'Synth 140 BPM Am.wav', analysis: { status: 'done', bpm, key } }).conflicts;
  for (const bpm of [70, 71, 280, 284]) {
    assert.equal(conflicts(bpm, 'A min').bpm.kind, 'half-double', String(bpm));
    assert.equal(needsReview(conflicts(bpm, 'A min').bpm), false, String(bpm));
  }
  // Too far from an octave to be the same beat.
  for (const bpm of [93.3, 72.7, 210]) assert.equal(needsReview(conflicts(bpm, 'A min').bpm), true, String(bpm));
  assert.equal(needsReview(conflicts(140, 'C maj').key), false);
  assert.equal(needsReview(conflicts(140, 'A maj').key), true);
  assert.equal(needsReview(conflicts(140, 'E min').key), true);
  assert.equal(needsReview({ kind: 'different', resolved: true }), false);
  assert.equal(needsReview(undefined), false);
});
test('a length of whole bars at the filename tempo settles a tempo conflict', () => {
  const kind = (label, bars, estimate, extra = 0) => effectiveMetadata({
    filename: `Loop ${label} BPM.wav`, duration: bars * 240 / label + extra, analysis: { status: 'done', bpm: estimate, key: null }
  }).conflicts.bpm.kind;
  // Whole loops of one or two bars, or any number of four-bar sections.
  for (const [label, bars] of [[50, 1], [90, 2], [140, 8], [124, 16], [78, 24]]) assert.equal(kind(label, bars, label * 1.3), 'length-fits', `${label} ${bars}`);
  assert.equal(kind(140, 8, 105, .07), 'length-fits');
  // A longer tail, or an odd number of bars, proves nothing.
  assert.equal(kind(140, 8, 105, .5), 'different');
  assert.equal(kind(140, 7, 105), 'different');
  assert.equal(kind(140, 8, 70), 'half-double');
  const unknownLength = effectiveMetadata({ filename: 'Loop 140 BPM.wav', duration: null, analysis: { status: 'done', bpm: 105, key: null } });
  assert.equal(unknownLength.conflicts.bpm.kind, 'different');
  assert.equal(needsReview(unknownLength.conflicts.bpm), true);
  // The filename's tempo stays in use, and the loop counts as one again.
  const trusted = { filename: 'Loop 140 BPM.wav', duration: 8 * 240 / 140, analysis: { status: 'done', bpm: 105, key: null } };
  Object.assign(trusted, effectiveMetadata(trusted));
  assert.deepEqual([trusted.bpm, trusted.bpmSource, needsReview(trusted.conflicts.bpm), loopBars(trusted)], [140, 'filename', false, 8]);
});
test('bare numbers remain weak hints and analysis fills missing metadata',()=>{
  const sample={filename:'take_120.wav',analysis:{status:'done',bpm:93,key:'Bb min'}};
  const m=effectiveMetadata(sample);assert.equal(m.bpm,93);assert.equal(m.bpmSource,'analysis');assert.equal(m.key,'A# min');assert.deepEqual(m.conflicts,{});
  sample.analysis.bpm=null;assert.equal(effectiveMetadata(sample).bpm,120);assert.equal(effectiveMetadata(sample).bpmSource,'filename-hint');
  sample.overrides={bpm:110};assert.equal(effectiveMetadata(sample).bpmSource,'manual');delete sample.overrides;
  sample.filename='untitled.wav';assert.equal(effectiveMetadata(sample).bpm,null);
});
test('a word that only looks like a key leaves the key to the analysis',()=>{
  const sample={filename:'Where I Am.wav',analysis:{status:'done',bpm:null,key:'G maj'}};
  const m=effectiveMetadata(sample);assert.equal(m.key,'G maj');assert.equal(m.keySource,'analysis');assert.deepEqual(m.conflicts,{});
});
test('folder inference is bounded, nearest-first, and specific filename roles win',()=>{
  const root=path.resolve('Melody Loops'),make=(name,dirs=[])=>({root,path:path.join(root,...dirs,name),filename:name});
  assert.deepEqual(classification(make('Americano - 143 BPM A# Min.wav')), {type:'Melodic',typeSource:'folder',typeHint:'Melody Loops'});
  assert.equal(classification(make('Mystery.wav',['Bass','Stems'])).type,'Bass');
  assert.equal(classification(make('Nueva - 118 BPM A# Min Bass.wav')).type,'Bass');
  assert.equal(classification(make('She Goes Pad 3.wav')).type,'Texture');
  assert.equal(classification(make('Americano Ride.wav')).type,'Drums');
  assert.equal(classification(make('Violin.wav')).typeSource,'filename');
  assert.equal(classification(make('What Monkey.wav')).typeSource,'folder');
  const unrelated={root:path.join(root,'Unsorted'),path:path.join(root,'Unsorted','What Monkey.wav'),filename:'What Monkey.wav'};
  assert.equal(classification(unrelated).type,'Other');
  assert.equal(classification({...unrelated,path:path.join(root,'Outside.wav')}).type,'Other');
});
test('existing records refresh without losing overrides and invalidate changed drum rules only',()=>{
  const root=path.resolve('Melody Loops');
  const sample={root,path:path.join(root,'Intro - 95 BPM D# Maj.wav'),filename:'Intro - 95 BPM D# Maj.wav',type:'Other',analysis:{status:'done',bpm:92,key:'Eb maj'},overrides:{bpm:96,key:null}};
  refreshSampleMetadata(sample);assert.equal(sample.type,'Melodic');assert.equal(sample.typeSource,'folder');assert.equal(sample.analysis.status,'done');assert.equal(sample.bpm,96);assert.equal(sample.key,null);
  sample.filename='Kick.wav';refreshSampleMetadata(sample);assert.equal(sample.type,'Drums');assert.equal(sample.analysis,undefined);assert.equal(sample.bpm,96);
});
