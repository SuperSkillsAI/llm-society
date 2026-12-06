// Hand-to-hand fights: who is likely to win, from each fighter's food, water and rest (each 0..1).
// Strength = the average of the three, in points (0-100). Within 10 points of each other it is a coin
// toss (50/50). From 10 points apart, the stronger one wins 50% + the gap, at most 90%:
// 10 points stronger -> 60%, 25 -> 75%, 40 or more -> 90%.
export const EVEN_FIGHT_GAP = 10;     // points: closer than this is 50/50
export const MAX_WIN_CHANCE = 0.9;

export function strength(needs) {
  const v = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
  // rounded to 0.01 so float noise can't push a gap of exactly 10 points to either side of the line
  return Math.round(((v(needs?.hunger) + v(needs?.thirst) + v(needs?.energy)) / 3) * 10000) / 100;
}

// Chance (0..1) that fighter a beats fighter b.
export function winChance(aNeeds, bNeeds) {
  const gap = strength(aNeeds) - strength(bNeeds);
  if (Math.abs(gap) < EVEN_FIGHT_GAP) return 0.5;
  const stronger = Math.min(MAX_WIN_CHANCE, 0.5 + Math.abs(gap) / 100);
  return gap > 0 ? stronger : 1 - stronger;
}
