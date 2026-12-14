import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateHostUrl, buildHttpsOptions } from '../src/tls.js';

describe('validateHostUrl', () => {
  it('accepts valid HTTPS host URLs and strips trailing slashes', () => {
    assert.equal(validateHostUrl('https://db.example.com:7080'), 'https://db.example.com:7080');
    assert.equal(validateHostUrl('  https://db.example.com:7080///  '), 'https://db.example.com:7080');
    assert.equal(validateHostUrl('https://proxy.example.com/dbb/'), 'https://proxy.example.com/dbb');
  });

  it('rejects non-HTTPS, empty, or malformed URLs', () => {
    assert.throws(() => validateHostUrl(''), /host/i);
    assert.throws(() => validateHostUrl('not-a-url'), /invalid host url/i);
    assert.throws(() => validateHostUrl('http://db.example.com:7080'), /https/i);
    assert.throws(() => validateHostUrl('https://user:pass@db.example.com:7080'), /credentials/i);
    assert.throws(() => validateHostUrl('https://db.example.com:7080?foo=bar'), /query/i);
    assert.throws(() => validateHostUrl('https://db.example.com:7080#frag'), /query|fragment/i);
  });
});

describe('buildHttpsOptions', () => {
  it('enforces TLS verification by default', () => {
    const warnings = [];
    const opts = buildHttpsOptions({ caCert: '', insecureSkipTlsVerify: false, warn: (m) => warnings.push(m) });
    assert.equal(opts.rejectUnauthorized, true);
    assert.equal(opts.ca, undefined);
    assert.equal(warnings.length, 0);
  });

  it('trusts custom PEM CA certificate in addition to root certificates', () => {
    const warnings = [];
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----';
    const opts = buildHttpsOptions({ caCert: pem, insecureSkipTlsVerify: false, warn: (m) => warnings.push(m) });
    assert.equal(opts.rejectUnauthorized, true);
    assert.ok(Array.isArray(opts.ca));
    assert.ok(opts.ca.includes(pem));
    assert.ok(opts.ca.length > 1);
    assert.equal(warnings.length, 0);
  });

  it('rejects malformed ca-cert PEM', () => {
    assert.throws(
      () => buildHttpsOptions({ caCert: 'not-a-pem', insecureSkipTlsVerify: false, warn: () => {} }),
      /PEM/i,
    );
  });

  it('emits deprecation warning when insecureSkipTlsVerify is true', () => {
    const warnings = [];
    const opts = buildHttpsOptions({ caCert: '', insecureSkipTlsVerify: true, warn: (m) => warnings.push(m) });
    assert.equal(opts.rejectUnauthorized, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /deprecated/i);
  });
});
