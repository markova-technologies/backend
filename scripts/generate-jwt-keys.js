#!/usr/bin/env node
/**
 * Generates an RSA key pair for auth-service JWT signing and prints
 * Render-ready environment variable values (newlines escaped as \n so each
 * key fits on a single line in the Render dashboard / render.yaml secrets).
 *
 * Usage:
 *   node scripts/generate-jwt-keys.js
 *
 * Copy the two printed lines into JWT_PRIVATE_KEY / JWT_PUBLIC_KEY. Without
 * these set, auth-service falls back to generating and persisting keys on
 * local disk (fine for local dev, unsafe on Render's ephemeral filesystem —
 * see backend/README.md).
 */
const { generateKeyPairSync } = require('crypto');

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const escape = (pem) => pem.trim().replace(/\n/g, '\\n');

console.log('JWT_PRIVATE_KEY=' + escape(privateKey));
console.log('JWT_PUBLIC_KEY=' + escape(publicKey));
