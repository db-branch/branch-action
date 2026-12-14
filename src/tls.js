import tls from 'node:tls';

/**
 * Validate and normalize the db-branch server base URL.
 * Requires HTTPS to prevent transmitting API tokens in cleartext.
 *
 * @param {string} raw
 * @returns {string}
 */
export function validateHostUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error('Input "host" must not be empty');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid host URL ${JSON.stringify(raw)}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Host URL must use https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Host URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Host URL must not contain query parameters or fragments');
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/**
 * Build TLS options for node:https requests.
 *
 * @param {{ caCert?: string, insecureSkipTlsVerify?: boolean, warn?: (msg: string) => void }} opts
 * @returns {{ rejectUnauthorized: boolean, ca?: string[] }}
 */
export function buildHttpsOptions({ caCert = '', insecureSkipTlsVerify = false, warn }) {
  if (insecureSkipTlsVerify) {
    warn?.(
      'Input "insecure-skip-tls-verify" is deprecated and disables TLS certificate verification. Use "ca-cert" instead.',
    );
    return { rejectUnauthorized: false };
  }

  const trimmedCa = String(caCert ?? '').trim();
  if (!trimmedCa) {
    return { rejectUnauthorized: true };
  }

  if (
    !trimmedCa.includes('-----BEGIN CERTIFICATE-----') ||
    !trimmedCa.includes('-----END CERTIFICATE-----')
  ) {
    throw new Error('Input "ca-cert" must contain one or more PEM-encoded X.509 certificates');
  }

  return {
    rejectUnauthorized: true,
    ca: [...tls.rootCertificates, trimmedCa],
  };
}
