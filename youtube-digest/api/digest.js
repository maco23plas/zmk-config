import { handleDigest } from '../lib/handler.js';
export const config = { maxDuration: 300 };
export default function handler(req, res) {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end('POST only');
  }
  return handleDigest(req, res);
}
