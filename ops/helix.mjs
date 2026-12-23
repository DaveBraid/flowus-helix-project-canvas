#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

// 只从本地文件读取机器凭据，拒绝重定向、URL 中的密码及非回环明文。
async function run() {
  const action = process.argv[2];
  if (!['capabilities', 'graph', 'plan', 'commit', 'status', 'recover'].includes(action) || process.argv.length !== 3) throw Error();
  const url = new URL(process.env.HELIX_URL);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) throw Error();
  url.pathname = url.pathname.replace(/\/$/, '') + '/machine/v1/' + action;
  const token = (await readFile(process.env.HELIX_TOKEN_FILE, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw Error();
  let body = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 100000) throw Error();
  }
  JSON.parse(body);
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body });
    if (!response.headers.get('content-type')?.startsWith('application/json')) throw Error();
    const result = await response.json();
    if (!response.ok || result.code) process.exitCode = 1;
    return result;
  } catch {
    process.exitCode = 2;
    return { code: 'TRANSPORT_UNKNOWN' };
  }
}
try { console.log(JSON.stringify(await run())); }
catch { console.log(JSON.stringify({ code: 'CLI_INPUT' })); process.exitCode = 2; }
