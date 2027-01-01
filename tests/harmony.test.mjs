import test from 'node:test';
import assert from 'node:assert/strict';
import { combinationCost, parseKey, sameScaleKeys, pitchPlan, renderPlan, chooseCombination, varietyPool, clampVariety, matchedAudition } from '../public/harmony.js';
import { normalizeWorkspace } from '../public/workspace.js';

test('key matching uses the shortest scale transposition and preserves major/minor', () => {
  assert.equal(parseKey('Bb min').name, 'A# min');
  assert.equal(parseKey('Cb maj').name, 'B maj');
  assert.equal(parseKey({}), null);
  for (const [source, target, shift, output] of [
    ['G# min','A min',1,'A min'], ['G min','A min',2,'A min'], ['E min','A min',5,'A min'],
    ['B min','A min',-2,'A min'], ['C maj','A min',0,'C maj'], ['A min','C maj',0,'A min'],
    ['E maj','A min',-4,'C maj'], ['F# maj','C maj',-6,'C maj'], ['Bb min','A# min',0,'A# min']
  ]) {
    const plan = pitchPlan({ type:'Melodic', key:source }, target);
    assert.equal(plan.semitones, shift, `${source} -> ${target}`);
    assert.equal(plan.outputKey, output);
  }
  assert.equal(pitchPlan({type:'Drums',key:'G min'},'A min').semitones,0);
  assert.equal(pitchPlan({type:'Texture',key:null},'A min').status,'unknown');
  assert.equal(pitchPlan({type:'Bass',key:'G min'},null).status,'original');
});

test('key and tempo processing are independent, and unknown metadata never implies a match', () => {
  const sample={type:'Bass',bpm:120,key:'G min'};
  assert.deepEqual(renderPlan(sample,{tempo:180,sync:false,key:'A min'}),{...pitchPlan(sample,'A min'),rate:1,octaves:0,tempoUnknown:false,processed:true});
  assert.equal(renderPlan(sample,{tempo:150,sync:true,key:null}).rate,1.25);
  const unknown=renderPlan({...sample,bpm:null,key:null},{tempo:180,sync:true,key:'A min'});
  assert.equal(unknown.processed,false);assert.equal(unknown.tempoUnknown,true);assert.equal(unknown.status,'unknown');
});

test('rerolls favor nearby tempo/key, retain variety, and preserve untouched layers and controls', () => {
  const settings={tempo:120,sync:true,key:'A min'};
  const sample=(id,bpm,key,type='Bass',extra={})=>({id,bpm,key,type,size:1000,duration:8,...extra});
  const pool=[sample('near',120,'A min'),sample('relative',122,'C maj'),sample('far',60,'D# min'),sample('unknown',null,null),sample('missing',120,'A min','Bass',{missing:true})];
  for(const random of [()=>0,()=>.9999]){
    const result=chooseCombination([{type:'Bass',id:null,volume:.4}],pool,settings,null,random);
    assert.ok(['near','relative'].includes(result[0].id));assert.equal(result[0].volume,.4);
  }
  const tracks=[{type:'Bass',id:'near',locked:true,volume:.3},{type:'Bass',id:'relative',mute:true},{type:'Texture',id:'texture',solo:true}];
  const result=chooseCombination(tracks,pool,settings,1,()=>0);
  assert.deepEqual(result[0],tracks[0]);assert.deepEqual(result[2],tracks[2]);assert.equal(result[1].mute,true);
  assert.notEqual(result[1].id,'near');assert.notEqual(result[1].id,'relative');
  const all=chooseCombination([{type:'Bass'},{type:'Bass'},{type:'Bass'}],pool,settings,null,()=>0);
  assert.equal(new Set(all.map(t=>t.id)).size,3);
  const scarce=chooseCombination([{type:'Bass',id:'gone'},{type:'Bass',id:'near'}],[pool[0]],settings,null,()=>0);
  assert.deepEqual(scarce.map(t=>t.id),['near',null]);
  assert.equal(chooseCombination([{type:'Bass',id:'old'}],[],settings)[0].id,'old');
  const long=sample('long',120,'G min','Bass',{duration:181});
  assert.equal(chooseCombination([{type:'Bass'}],[long],settings)[0].id,undefined);
  assert.equal(chooseCombination([{type:'Bass'}],[long],{...settings,key:null})[0].id,'long');
  const single=chooseCombination([{type:'Bass',id:'near'},{type:'Bass',id:'relative'}],pool,settings,0,()=>0);
  assert.notEqual(single[0].id,'relative');assert.deepEqual(single[1],{type:'Bass',id:'relative'});
});

test('session keys persist canonically, old sets keep original pitch, and new workspaces match by default', () => {
  assert.equal(normalizeWorkspace(null).key,'A min');assert.equal(normalizeWorkspace(null).sync,true);
  assert.equal(normalizeWorkspace({tracks:[],sync:false}).key,null);
  assert.equal(normalizeWorkspace({tracks:[],key:'Bb min'},{strict:true}).key,'A# min');
  for(const key of ['',false,{},12,'C','H min'])assert.throws(()=>normalizeWorkspace({tracks:[],key},{strict:true}),{status:400});
  assert.equal(normalizeWorkspace({tracks:[],key:'invalid'}).key,null);
});

test('variety narrows or widens the weighted pool while 0.5 keeps the original behaviour', () => {
  assert.deepEqual(varietyPool(.5), { band: 2, temperature: 1 });
  assert.deepEqual(varietyPool(undefined), varietyPool(.5));
  assert.equal(clampVariety(-1), 0);assert.equal(clampVariety(Number.NaN), .5);
  assert.ok(varietyPool(0).band < 1 && varietyPool(1).band > 10);
  const settings={tempo:120,sync:true,key:'A min'};
  // Costs: exact 0, +3 BPM ~0.4, 132 BPM ~1.4, 160 BPM ~4.2, 170 BPM ~6.0
  // (stretched 1.41× into double time, the farthest a tempo can be).
  const pool=[120,123,132,160,170].map((bpm,n)=>({id:`b${n}`,type:'Bass',bpm,key:'A min',size:1000,duration:7}));
  const picks=variety=>{
    const seen=new Set();
    for(let n=0;n<200;n++)seen.add(chooseCombination([{type:'Bass'}],pool,{...settings,variety},null,()=>n/200)[0].id);
    return [...seen].sort();
  };
  assert.deepEqual(picks(0),['b0']);
  assert.deepEqual(picks(.5),['b0','b1','b2']);
  assert.deepEqual(picks(1),['b0','b1','b2','b3','b4']);
  // Old call shape, without variety, is unchanged for the server.
  for(const random of [()=>0,()=>.5,()=>.9999]){
    assert.deepEqual(chooseCombination([{type:'Bass'}],pool,settings,null,random),chooseCombination([{type:'Bass'}],pool,{...settings,variety:.5},null,random));
  }
});

test('rerolls skip sounds heard lately without leaving the variety band', () => {
  const settings = { tempo: 120, key: 'A min' };
  // One semitone costs .7, so these cost 0, .7, 1.4, 2.1 and 2.8.
  const pool = ['A min', 'G# min', 'G min', 'F# min', 'F min'].map((key, i) => ({ id: `b${i}`, type: 'Bass', bpm: 120, key, size: 1, duration: 8, loopBars: null }));
  const roll = (count, variety) => {
    let track = { type: 'Bass', id: null };
    const heard = [];
    for (let n = 0; n < count; n++) {
      [track] = chooseCombination([track], pool, { ...settings, variety, recent: [...heard].reverse() }, 0, () => 0);
      heard.push(track.id);
    }
    return heard;
  };
  assert.deepEqual(roll(3, 0), ['b0', 'b1', 'b2'], 'Safe works outwards from the closest match');
  for (const variety of [0, .5]) {
    const heard = roll(12, variety);
    // The band starts at the best sound other than the current one, so with
    // b0 playing it reaches b3 (.7 + 2) but never b4.
    assert.deepEqual([...new Set(heard)].sort(), ['b0', 'b1', 'b2', 'b3'], 'never past the Balanced band');
    heard.slice(2).forEach((id, n) => assert.notEqual(id, heard[n], 'never straight back to the sound before'));
  }
  assert.equal(new Set(roll(5, 1)).size, 5, 'Wild hears everything in reach before repeating');
  assert.equal(chooseCombination([{ type: 'Bass' }], [pool[0]], { ...settings, recent: ['b0'] }, 0)[0].id, 'b0', 'a lone match is still used');
});

test('variety is stored in workspaces, validated strictly and defaults for older sets', () => {
  assert.equal(normalizeWorkspace(null).variety,.5);
  assert.equal(normalizeWorkspace({tracks:[]}).variety,.5);
  assert.equal(normalizeWorkspace({tracks:[],variety:0},{strict:true}).variety,0);
  assert.equal(normalizeWorkspace({tracks:[],variety:1},{strict:true}).variety,1);
  for(const variety of [-.1,1.1,'wild',null,Number.NaN])assert.throws(()=>normalizeWorkspace({tracks:[],variety},{strict:true}),{status:400});
  assert.equal(normalizeWorkspace({tracks:[],variety:3}).variety,1);
});

test('auditions are matched only when a render would change them and fits its limits', () => {
  const session = { tempo: 120, sync: true, key: 'E min' };
  const chords = { id: 'c', type: 'Melodic', bpm: 92, key: 'A min', duration: 10, size: 1e6 };
  const plan = matchedAudition(chords, session);
  assert.equal(plan.semitones, -5);
  assert.ok(Math.abs(plan.rate - 120 / 92) < 1e-9);
  assert.equal(matchedAudition(chords, { tempo: 92, sync: true, key: 'A min' }), null, 'already in tempo and key');
  assert.equal(matchedAudition({ ...chords, bpm: null, key: null }, session), null, 'unknown tempo and key play as recorded');
  assert.equal(matchedAudition({ ...chords, type: 'Drums', bpm: 92 }, { ...session, sync: false }), null, 'drums keep their pitch');
  assert.equal(matchedAudition({ ...chords, duration: 200 }, session), null, 'too long to render');
  assert.equal(matchedAudition({ ...chords, duration: undefined }, session), null, 'length not known yet');
  assert.equal(matchedAudition({ ...chords, size: 101 * 1024 * 1024 }, session), null, 'too large to render');
  assert.equal(matchedAudition({ ...chords, missing: true }, session), null);
});

test('a key shares its notes with its relative major or minor', () => {
  assert.deepEqual(sameScaleKeys('A min'), ['A min', 'C maj']);
  assert.deepEqual(sameScaleKeys('Eb maj'), ['D# maj', 'C min']);
  assert.deepEqual(sameScaleKeys('C# min'), ['C# min', 'E maj']);
  assert.deepEqual(sameScaleKeys('not a key'), []);
});

test('only an open tempo conflict holds a sample back in rerolls', () => {
  const settings = { tempo: 140, sync: true, key: 'A min' };
  const sample = { bpm: 140, key: 'A min', bpmSource: 'filename' };
  const cost = conflicts => combinationCost({ ...sample, conflicts }, settings);
  assert.equal(cost({ bpm: { kind: 'half-double', resolved: false }, key: { kind: 'relative-key', resolved: false } }), cost({}));
  assert.equal(cost({ bpm: { kind: 'different', resolved: false } }), cost({}) + 2);
  assert.equal(cost({ bpm: { kind: 'length-fits', resolved: false } }), cost({}));
  assert.equal(cost({ key: { kind: 'different', resolved: false } }), cost({}));
});
