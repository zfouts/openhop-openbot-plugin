'use strict';
// ---------------------------------------------------------------- tab: weather
function tabWeather() {
  const w = cfg.weather;
  return { el: h('div', {},
    card('Weather (!wx)', { desc: 'Users ask for a place: !wx 76131, !wx Karlsruhe, !wx 32.9,-97.3.',
      more: ['Where the data comes from', 'Places are looked up with OpenStreetMap Nominatim and forecasts come from Open-Meteo. Both are free, need no key, and work worldwide.'] },
      h('div', {},
        setting('Units', 'Auto picks by the place asked about.', sel(w, 'units', [['auto', 'Auto (by the place asked about)'], ['imperial', 'Imperial (F, mph)'], ['metric', 'Metric (C, km/h)']])),
        setting('Default country for bare postal codes', 'Empty = worldwide. Users can still type "76131 DE".', textIn(w, 'default_country', { mono: true, ph: 'us' })),
        setting('Contact (optional)', 'Added to the User-Agent sent to Nominatim and Open-Meteo, as their usage policies ask.', textIn(w, 'contact', { mono: true, ph: 'you@example.com' }))),
      explain('Why a default country', 'A bare 76131 is Fort Worth in the US and Karlsruhe in Germany. This picks which one; users can still type "76131 DE". Empty = worldwide.'))) };
}
