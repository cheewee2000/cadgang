import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewReport } from '../web/report.js';

test('the review report lists each note with its status, and a note cannot break the page', () => {
  const html = reviewReport({ title: 'lid', when: 'today', png: 'data:image/png;base64,AAAA', drawn: 2,
    notes: [{ text: 'wall <2 mm> & "thin"', on: 'lid', at: 'Jan 1', status: 'open' }, { text: 'ok', on: '', at: 'Jan 1', status: 'done' }] });
  assert.match(html, /<td>1<\/td><td>wall &lt;2 mm&gt; &amp; &quot;thin&quot;<\/td><td>lid<\/td><td>Jan 1<\/td><td>open<\/td>/);
  assert.match(html, /2 notes, 1 open; 2 drawn marks in the picture\./);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
});
