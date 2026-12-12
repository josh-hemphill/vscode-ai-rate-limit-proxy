const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

function certificatePaths(dir) {
  return { cert: path.join(dir, 'cert.pem'), key: path.join(dir, 'key.pem') };
}

function createCertificate(dir) {
  const { cert, key } = certificatePaths(dir);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-batch', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { cert, key };
}

function readCertificate(dir) {
  const { cert, key } = certificatePaths(dir);
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

module.exports = { createCertificate, readCertificate };
