// Protein by brand, looked up in December 2026. "type" is the generic flour it behaves like (see FLOURS in calc.js).
// range: the figure is published as a range and protein is its middle.
// basis: 'miller' = the miller's own figure; 'other' = from reviews or retailers, so worth checking against the bag.
// Sources
//   King Arthur       kingarthurbaking.com/blog/2023/09/25/protein-percentage-in-flour and its professional flour list
//   Central Milling   centralmilling.com product pages
//   Bob's Red Mill    Bob's Red Mill Flour Guide (PDF)
//   Caputo            mulinocaputo.it (Manitoba Oro); brickovenbaker.com and thefreshloaf.com (others)
//   Supermarket all-purpose    America's Test Kitchen, 2017; bread flours from baker-compiled lists
export const BRANDS = [
  { id: 'ka-ap', brand: 'King Arthur', name: 'All-Purpose', type: 'ap', protein: 11.7, basis: 'miller' },
  { id: 'ka-bread', brand: 'King Arthur', name: 'Bread Flour', type: 'bread', protein: 12.7, basis: 'miller' },
  { id: 'ka-gluten', brand: 'King Arthur', name: 'High-Gluten (Sir Lancelot)', type: 'strong', protein: 14.2, basis: 'miller' },
  { id: 'ka-ww', brand: 'King Arthur', name: 'Whole Wheat', type: 'ww', protein: 13.2, basis: 'miller' },
  { id: 'ka-www', brand: 'King Arthur', name: 'White Whole Wheat', type: 'ww', protein: 13.2, basis: 'miller' },
  { id: 'brm-ap', brand: 'Bob’s Red Mill', name: 'Unbleached All-Purpose', type: 'ap', protein: 11, range: [10, 12], basis: 'miller' },
  { id: 'brm-bread', brand: 'Bob’s Red Mill', name: 'Artisan Bread Flour', type: 'bread', protein: 13, range: [12.5, 13.5], basis: 'miller' },
  { id: 'brm-ww', brand: 'Bob’s Red Mill', name: 'Whole Wheat', type: 'ww', protein: 14, range: [13, 15], basis: 'miller' },
  { id: 'brm-ivory', brand: 'Bob’s Red Mill', name: 'Ivory Whole Wheat', type: 'ww', protein: 12, range: [11, 13], basis: 'miller' },
  { id: 'cm-abc', brand: 'Central Milling', name: 'Organic Artisan Bakers Craft', type: 'bread', protein: 11.5, basis: 'miller' },
  { id: 'cm-abcp', brand: 'Central Milling', name: 'Organic Artisan Bakers Craft Plus', type: 'bread', protein: 11.5, basis: 'miller' },
  { id: 'cm-high', brand: 'Central Milling', name: 'Organic High Mountain', type: 'strong', protein: 13.5, basis: 'miller' },
  { id: 'cm-bee', brand: 'Central Milling', name: 'Organic Beehive All-Purpose', type: 'ap', protein: 10.5, basis: 'miller' },
  { id: 'gm-ap', brand: 'Gold Medal', name: 'All-Purpose', type: 'ap', protein: 10.5, basis: 'other' },
  { id: 'gm-bread', brand: 'Gold Medal', name: 'Bread Flour', type: 'bread', protein: 12, basis: 'other' },
  { id: 'pb-ap', brand: 'Pillsbury', name: 'All-Purpose', type: 'ap', protein: 10.5, range: [10, 11], basis: 'other' },
  { id: 'pb-bread', brand: 'Pillsbury', name: 'Bread Flour', type: 'bread', protein: 12.5, range: [12, 12.9], basis: 'other' },
  { id: 'hc-ap', brand: 'Heckers / Ceresota', name: 'All-Purpose', type: 'ap', protein: 11.6, range: [11.4, 11.8], basis: 'other' },
  { id: 'wl-ap', brand: 'White Lily', name: 'All-Purpose', type: 'ap', protein: 7.8, range: [7, 8.5], basis: 'other' },
  { id: 'cap-pizza', brand: 'Caputo', name: '00 Pizzeria', type: 't00', protein: 12.5, basis: 'other' },
  { id: 'cap-chef', brand: 'Caputo', name: '00 Chef’s (Cuoco)', type: 't00', protein: 13, basis: 'other' },
  { id: 'cap-oro', brand: 'Caputo', name: 'Manitoba Oro', type: 'strong', protein: 14, basis: 'miller' },
];
