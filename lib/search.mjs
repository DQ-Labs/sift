// Collection search ignores spaces, dashes and underscores inside a word, so
// "DrumLoop" also finds "Drum Loop", "Drum-Loop" and "Drum_Loop".

const separators = /[\s_-]+/g;
// Shorter words match only as typed. "cm" would otherwise find every sample in
// C minor and C major, whose keys are stored as "C min" and "C maj".
const shortestJoinedWord = 4;

export function searchWords(query) {
  return query.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

// The word without its separators, or null when it is too short to loosen.
export function joinedWord(word) {
  const joined = word.replace(separators, '');
  return joined.length >= shortestJoinedWord ? joined : null;
}

// A spread-out match has to begin where a word or number begins. Without that,
// "bass" would be found in "club assets".
function wordStart(character) {
  if (/\p{L}/u.test(character)) return '(?<!\\p{L})';
  if (/\p{N}/u.test(character)) return '(?<!\\p{N})';
  return '';
}

function joinedPattern(joined) {
  const characters = [...joined];
  const escaped = characters.map(character => character.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
  return new RegExp(wordStart(characters[0]) + escaped.join('[\\s_-]*'), 'u');
}

// A query tests one word against many samples, so the last pattern is kept.
let lastJoined = null;
let lastPattern = null;

export function matchesJoined(text, joined) {
  if (text.includes(joined)) return true;
  if (joined !== lastJoined) {
    lastPattern = joinedPattern(joined);
    lastJoined = joined;
  }
  return lastPattern.test(text);
}
