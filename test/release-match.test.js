import test from 'node:test';
import assert from 'node:assert/strict';
import { matchRelease, resolution } from '../src/lib/server/releaseMatch.js';
import { displayDirector, displayTitle } from '../src/lib/util.js';

const is = (name, titles, years) => matchRelease(name, { titles: [titles].flat(), years: [years].flat() });

test('recognises releases by title and year', () => {
  const jeanne = 'Jeanne Dielman, 23 quai du Commerce, 1080 Bruxelles';
  assert.ok(is('Jeanne.Dielman.23.Quai.du.Commerce.1080.Bruxelles.1975.1080p.BluRay', jeanne, [1975, 1976]));
  assert.ok(is('Jeanne.Dielman.1976.720p', jeanne, [1975, 1976]));
  assert.ok(is('2001.A.Space.Odyssey.1968.2160p', '2001: A Space Odyssey', 1968));
  assert.ok(is('1984.1984.1080p', '1984', 1984));
  assert.ok(is('Le.Mepris.AKA.Contempt.1963.1080p', ['Contempt'], 1963));
  assert.ok(is('Amelie.2001.1080p', 'Amélie', 2001));
});
test('a shortened title counts for less, and never for a series or a box set', () => {
  assert.equal(is('Jeanne.Dielman.1975.1080p', 'Jeanne Dielman, 23 quai du Commerce', 1975), 'short');
  assert.equal(is('Three.Colors.Red.1994.1080p', 'Three Colors: Red', 1994), 'full');
  assert.ok(!is('Three.Colors.1994.1080p', 'Three Colors: Red', 1994));
  assert.ok(!is('Three.Colors.Red.1994.Trilogy.1080p', 'Three Colors: Red', 1994));
  assert.ok(!is('Before.Sunrise.1995-2013.1080p', 'Before Sunrise', 1995));
});
test('refuses other films', () => {
  assert.ok(!is('Car.Crash.1996.1080p', 'Crash', 1996));
  assert.ok(!is('Crash.2004.1080p', 'Crash', 1996));
  assert.ok(!is('Alien.2017.1080p', 'Alien: Covenant', 2017));
  assert.ok(!is('Alien.Covenant.2017.1080p', 'Alien', 2017));
});
test('reads the real resolution, not a number in the title', () => {
  assert.equal(resolution('Jeanne.Dielman.1080.Bruxelles.1975.720p.BluRay'), 720);
  assert.equal(resolution('Bluray-2160p'), 2160);
  assert.equal(resolution('DVD'), 480);
  assert.equal(resolution('1080 Bruxelles'), 0);
});
test('puts catalogue names in natural order', () => {
  assert.equal(displayTitle('Rules of the Game, The'), 'The Rules of the Game');
  assert.equal(displayTitle("Avventura, L'"), "L'Avventura");
  assert.equal(displayTitle('Enfield Haunting, The [TV]'), 'The Enfield Haunting [TV]');
  assert.equal(displayTitle('Paris, Texas'), 'Paris, Texas');
  assert.equal(displayDirector('Powell, Michael & Emeric Pressburger'), 'Michael Powell & Emeric Pressburger');
  assert.equal(displayDirector('Abel, Dominique/Fiona Gordon'), 'Dominique Abel, Fiona Gordon');
  assert.equal(displayDirector('Hong Sang-soo'), 'Hong Sang-soo');
});
