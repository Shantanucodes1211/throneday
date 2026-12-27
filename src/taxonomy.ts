/** Business categories and the words that indicate them. Phrases are matched as phrases. English and German. */
export const TAXONOMY: Record<string, { label: string; words: string[] }> = {
  accounting: { label: 'Accounting and tax', words: ['accounting', 'accountant', 'bookkeeping', 'bookkeeper', 'tax', 'payroll', 'invoice', 'invoicing', 'vat', 'audit', 'steuer', 'steuerberater', 'buchhaltung'] },
  automotive: { label: 'Automotive', words: ['car', 'auto', 'vehicle', 'garage', 'mechanic', 'tyre', 'tire', 'dealership', 'motorcycle', 'car rental', 'autowerkstatt', 'werkstatt'] },
  beauty: { label: 'Beauty and hair', words: ['hair', 'hairdresser', 'barber', 'salon', 'beauty', 'nail', 'makeup', 'cosmetics', 'skincare', 'spa', 'friseur', 'kosmetik'] },
  childcare: { label: 'Children and family', words: ['baby', 'child', 'children', 'kid', 'toy', 'nursery', 'daycare', 'babysitter', 'kindergarten', 'parenting'] },
  cleaning: { label: 'Cleaning', words: ['cleaning', 'cleaner', 'laundry', 'janitorial', 'housekeeping', 'reinigung'] },
  education: { label: 'Education and courses', words: ['course', 'school', 'tutor', 'tutoring', 'training', 'lesson', 'language course', 'learn', 'education', 'university', 'nachhilfe', 'sprachkurs'] },
  events: { label: 'Events and tickets', words: ['event', 'wedding', 'party', 'concert', 'ticket', 'dj', 'festival', 'conference', 'catering', 'hochzeit'] },
  fashion: { label: 'Fashion and accessories', words: ['fashion', 'clothing', 'clothes', 'shoe', 'sneaker', 'dress', 'jewellery', 'jewelry', 'watch', 'handbag', 'apparel', 'mode', 'schmuck'] },
  finance: { label: 'Finance and insurance', words: ['bank', 'loan', 'insurance', 'mortgage', 'credit', 'investment', 'investing', 'broker', 'pension', 'versicherung', 'kredit'] },
  fitness: { label: 'Fitness and sport', words: ['gym', 'fitness', 'yoga', 'personal trainer', 'pilates', 'sport', 'running', 'cycling', 'bike', 'football', 'fitnessstudio'] },
  food: { label: 'Restaurants and food', words: ['restaurant', 'cafe', 'coffee', 'bakery', 'pizza', 'food', 'takeaway', 'bar', 'grocery', 'wine', 'beer', 'chocolate', 'bread', 'dinner', 'lunch', 'breakfast', 'sushi', 'burger', 'vegan', 'bäckerei', 'essen'] },
  games: { label: 'Games and entertainment', words: ['game', 'gaming', 'video game', 'board game', 'esports', 'streaming', 'movie', 'music', 'spiele'] },
  health: { label: 'Health', words: ['doctor', 'dentist', 'clinic', 'pharmacy', 'health', 'physiotherapy', 'therapy', 'therapist', 'medical', 'optician', 'glasses', 'arzt', 'zahnarzt', 'apotheke'] },
  home: { label: 'Home, repair and garden', words: ['plumber', 'plumbing', 'electrician', 'roofing', 'roofer', 'painter', 'carpenter', 'furniture', 'sofa', 'garden', 'gardener', 'renovation', 'kitchen', 'boiler', 'heating', 'leak', 'locksmith', 'handyman', 'interior', 'klempner', 'elektriker', 'möbel', 'handwerker'] },
  it_services: { label: 'IT and hosting', words: ['it support', 'hosting', 'web hosting', 'cloud', 'cybersecurity', 'server', 'domain', 'backup', 'computer repair', 'vpn', 'network'] },
  legal: { label: 'Legal', words: ['lawyer', 'attorney', 'solicitor', 'legal', 'notary', 'law firm', 'contract', 'anwalt', 'rechtsanwalt', 'notar'] },
  logistics: { label: 'Moving and logistics', words: ['moving company', 'removal', 'courier', 'shipping', 'freight', 'logistics', 'delivery', 'storage', 'umzug', 'spedition'] },
  marketing: { label: 'Marketing and design', words: ['marketing', 'seo', 'advertising', 'branding', 'logo', 'graphic design', 'web design', 'website design', 'copywriting', 'photographer', 'photography', 'social media', 'werbung', 'fotograf'] },
  pets: { label: 'Pets', words: ['pet', 'dog', 'cat', 'vet', 'veterinary', 'veterinarian', 'dog food', 'grooming', 'aquarium', 'tierarzt', 'hund', 'katze'] },
  real_estate: { label: 'Property', words: ['real estate', 'property', 'apartment', 'flat', 'house for sale', 'estate agent', 'realtor', 'rent', 'letting', 'immobilien', 'wohnung', 'makler'] },
  recruiting: { label: 'Jobs and recruiting', words: ['job', 'recruiting', 'recruitment', 'recruiter', 'staffing', 'career', 'hiring', 'cv', 'resume', 'stellenangebote'] },
  shopping: { label: 'Shops and gifts', words: ['gift', 'shop', 'online shop', 'store', 'book', 'bookshop', 'stationery', 'flower', 'florist', 'geschenk', 'blumen'] },
  software: { label: 'Software and apps', words: ['software', 'saas', 'app', 'crm', 'automation', 'api', 'developer', 'programming', 'software development', 'analytics', 'project management', 'accounting software'] },
  travel: { label: 'Travel and hotels', words: ['hotel', 'travel', 'flight', 'holiday', 'vacation', 'hostel', 'tour', 'tourism', 'airbnb', 'camping', 'cruise', 'reise', 'urlaub', 'ferienwohnung'] },
  other: { label: 'Other', words: [] },
};
export const CATEGORY_IDS = Object.keys(TAXONOMY);

const singular = (w: string) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y'
  : w.length > 4 && /(ch|sh|ss|x)es$/.test(w) ? w.slice(0, -2)
  : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
export const tokens = (text: string) => (text.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []).map(singular);

const LEXICON = Object.entries(TAXONOMY).flatMap(([id, c]) => c.words.map((w) => ({ id, phrase: tokens(w) })));

/** Scores categories by distinct matching terms; longer phrases count more. */
export function scoreCategories(text: string): Map<string, number> {
  const t = tokens(text);
  const at = new Map<string, number[]>();
  t.forEach((w, i) => at.set(w, [...(at.get(w) ?? []), i]));
  const score = new Map<string, number>();
  for (const { id, phrase } of LEXICON) {
    const hit = at.get(phrase[0]!)?.some((i) => phrase.every((w, k) => t[i + k] === w));
    if (hit) score.set(id, (score.get(id) ?? 0) + phrase.length ** 2);
  }
  return score;
}

/** The clearly dominant categories, at most three. Weak matches next to a strong one are dropped. */
export function topCategories(text: string): string[] {
  const ranked = [...scoreCategories(text)].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const best = ranked[0]?.[1] ?? 0;
  return ranked.filter(([, s]) => s >= best * 0.6).slice(0, 3).map(([id]) => id);
}
