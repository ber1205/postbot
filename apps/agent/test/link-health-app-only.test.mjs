import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPromoLink } from '../src/linkHealth.js';

test('App-only generic promo bypasses generic fallback health check', async () => {
  const agent = {
    store: {
      state: {},
      save() {},
    },
    log() {},
  };
  const result = await verifyPromoLink(agent, {
    promoGoUrl: 'https://apexslide.cc.cd/LIKEUdrama/go/op_001/es-dub/reelshort/852139',
    promoLandingUrl: 'https://apexslide.cc.cd/LIKEUdrama/op_001/es-dub',
    language: 'es',
    ownerSubId: 'op_001',
    apexSource: 'reelshort',
    apexBaseId: '852139',
    appOnly: true,
    allowAppOnly: true,
    linkError: 'generic_app_link',
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK_APP_ONLY');
});
