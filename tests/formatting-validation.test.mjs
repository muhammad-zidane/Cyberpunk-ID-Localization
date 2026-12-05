import assert from 'node:assert/strict';
import { it } from 'node:test';

import { validateFormattingTokens } from '../scripts/lib/validation-rules.mjs';

const SOURCE = String.raw`<mothertongue l="mex" m="mamá" b="You raise a glass to your " a=", your <Rich color=\"MainColors.ActiveBlue\">hermana</>. To the <Rich color=\"MainColors.ActiveBlue\">mamacita</> you'll meet at the bar. But \"this\" – doesn't say a damn thing."/>`;

it('accepts nested Rich tags and escaped quotes inside mothertongue attributes', () => {
  const candidate = String.raw`<mothertongue l="mex" m="mamá" b="Kau angkat gelasmu untuk " a=", <Rich color=\"MainColors.ActiveBlue\">hermana</>-mu. Untuk <Rich color=\"MainColors.ActiveBlue\">mamacita</> yang akan kautemui di bar. Tapi \"ini\" – tak menjelaskan apa-apa."/>`;
  assert.equal(validateFormattingTokens(SOURCE, SOURCE).passed, true);
  assert.equal(validateFormattingTokens(SOURCE, candidate).passed, true);
});

it('still rejects a candidate that drops a Rich tag', () => {
  const candidate = String.raw`<mothertongue l="mex" m="mamá" b="Kau angkat gelas untuk 'hermanamu'. Untuk <Rich color=\"MainColors.ActiveBlue\">mamacita</> yang akan kau temui di bar." a=""/>`;
  const result = validateFormattingTokens(SOURCE, candidate);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((e) => e.includes('<Rich>')));
});