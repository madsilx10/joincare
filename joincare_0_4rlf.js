const { ethers } = require('ethers');
const fs = require('fs');
const { execFileSync } = require('child_process');
const path = require('path');

const INVITE_CODE = 'RXC9Q0';
const BASE_URL = 'https://joincarelabs.com';
const BSC_RPC = 'https://bsc-dataseed.binance.org/';
const CHECKIN_CONTRACT = ethers.getAddress('0xe029161be55922edf3ec9d222142edf057d196ee');
const CHECKIN_DATA = '0x183ff085';
const TG_BIND_SCRIPT = path.join(__dirname, 'tg_bind.py');
const TG_DAILY_SCRIPT = path.join(__dirname, 'tg_daily.py');

const HEADERS = {
  'Content-Type': 'application/json',
  'Jc-Language': 'en-us',
  'Accept': '*/*',
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  'Sec-Ch-Ua': '"Mises";v="141", "Not?A_Brand";v="8", "Chromium";v="141"',
  'Sec-Ch-Ua-Mobile': '?1',
  'Sec-Ch-Ua-Platform': '"Android"',
  'Referer': `${BASE_URL}/?invite_code=${INVITE_CODE}`,
  'Origin': BASE_URL,
};

async function generateSignature(authToken, method, urlPath, body, requestId, uid, time) {
  let message = '';
  if (method !== 'GET' && body && body !== '""') message += body;
  message += urlPath;
  message += requestId;
  if (authToken) message += authToken.slice(-8);
  message += String(uid);
  message += String(time);

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(authToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function signedPost(urlPath, body, uid, authToken) {
  const requestId = crypto.randomUUID();
  const jcTime = String(Math.floor(Date.now() / 1000));
  const bodyStr = JSON.stringify(body);
  const sig = await generateSignature(authToken, 'POST', urlPath, bodyStr, requestId, uid, jcTime);
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method: 'POST',
    headers: { ...HEADERS, 'Jc-Person': String(uid), 'Jc-Sign': authToken, 'Jc-Request-Id': requestId, 'Jc-Time': jcTime, 'Jc-Signature': sig },
    body: bodyStr,
  });
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch (e) {
    console.log(`[!] Non-JSON POST ${urlPath} (${res.status}): ${text.slice(0, 200)}`);
    return {};
  }
}

async function signedGet(urlPath, uid, authToken) {
  const requestId = crypto.randomUUID();
  const jcTime = String(Math.floor(Date.now() / 1000));
  const sig = await generateSignature(authToken, 'GET', urlPath, '', requestId, uid, jcTime);
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method: 'GET',
    headers: { ...HEADERS, 'Jc-Person': String(uid), 'Jc-Sign': authToken, 'Jc-Request-Id': requestId, 'Jc-Time': jcTime, 'Jc-Signature': sig },
  });
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch (e) {
    console.log(`[!] Non-JSON GET ${urlPath} (${res.status}): ${text.slice(0, 200)}`);
    return {};
  }
}

async function get(url, params = {}) {
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const res = await fetch(u, { headers: HEADERS });
  return res.json();
}

async function post(url, body, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...HEADERS, ...extraHeaders },
    body: JSON.stringify(body),
  });
  return res.json();
}

// ---- Auth ----
async function connectWallet(privateKey) {
  const wallet = new ethers.Wallet(privateKey);
  const walletAddress = wallet.address;
  console.log(`\n[*] ${walletAddress}`);

  const { data: { registered } } = await get(`${BASE_URL}/client/login/v1/registrationStatus`, { walletAddress });
  const action = registered ? 'login' : 'register';
  const { data: { nonce, message } } = await get(`${BASE_URL}/client/auth/v1/nonce`, { walletAddress, action });
  const signature = await wallet.signMessage(message);

  const endpoint = registered ? `${BASE_URL}/client/login/v1/login` : `${BASE_URL}/client/login/v1/register`;
  const { data } = await post(endpoint, { walletAddress, inviteCode: INVITE_CODE, message, signature });
  console.log(`[+] Auth OK! UID: ${data.uid}`);

  return { wallet, walletAddress, uid: data.uid, authToken: data.signature };
}

// ---- Task Info ----
async function getTaskInfo({ uid, authToken }) {
  const res = await signedGet('/client/taskhall/v1/info', uid, authToken);
  return res?.data || {};
}

// ---- CheckIn ----
async function checkIn({ wallet, walletAddress, uid, authToken }, taskInfo) {
  const info = taskInfo?.checkInTask;
  const todayDate = new Date().getUTCDate();

  if (info?.status === 'COMPLETED' && info?.checkedDates?.includes(todayDate)) {
    console.log(`[~] CheckIn sudah dilakukan hari ini, skip tx`);
    return info;
  }

  console.log(`[*] CheckIn: ${walletAddress}`);
  const provider = new ethers.JsonRpcProvider(BSC_RPC);
  const signer = wallet.connect(provider);

  const tx = await signer.sendTransaction({
    to: CHECKIN_CONTRACT,
    data: CHECKIN_DATA,
    gasLimit: 60000n,
    gasPrice: ethers.parseUnits('0.05', 'gwei'),
  });

  console.log(`[*] Tx: ${tx.hash}`);
  await tx.wait();
  console.log(`[*] Tx confirmed!`);

  await signedPost('/client/taskhall/v1/checkIn', { txHash: tx.hash }, uid, authToken);

  const reconcileRes = await signedPost('/client/taskhall/v1/checkIn/reconcile', {}, uid, authToken);
  const d = reconcileRes?.data;
  console.log(`[+] CheckIn OK! point=${d?.point}, total=${d?.totalPoint}, streak=${d?.continuousCheckInDays}`);

  return d;
}

// ---- Telegram Bind ----
async function bindTelegram({ uid, authToken }, sessionString) {
  console.log(`[*] Bind Telegram uid=${uid}`);

  const bindRes = await signedGet('/client/auth/v1/tgBindLink', uid, authToken);
  if (!bindRes?.data?.url) {
    console.log(`[-] tgBindLink gagal`);
    return false;
  }

  const botUrl = bindRes.data.url;
  let pyOut = '';
  try {
    pyOut = execFileSync('python', [TG_BIND_SCRIPT, sessionString, botUrl], {
      timeout: 60000, encoding: 'utf-8',
    }).trim();
  } catch (e) {
    pyOut = (e.stdout || '').trim() || e.message;
  }
  console.log(`[*] TG: ${pyOut}`);

  if (pyOut.startsWith('ERROR')) return false;

  const checkRes = await signedPost('/client/taskhall/v1/checkTgJoin', {}, uid, authToken);
  const verified = checkRes?.data?.verified;
  console.log(`[*] checkTgJoin: verified=${verified}`);

  const chatRes = await signedPost('/client/taskhall/v1/completeTask', { platform: 'telegram', task_key: 'chat' }, uid, authToken);
  console.log(`[+] completeTask chat: ${JSON.stringify(chatRes?.data)}`);

  return true;
}

// ---- TG Daily Chat ----
async function sendTgDaily(sessionString, idx) {
  console.log(`[*] TG Daily chat akun ${idx + 1}`);
  let pyOut = '';
  try {
    pyOut = execFileSync('python', [TG_DAILY_SCRIPT, sessionString], {
      timeout: 60000, encoding: 'utf-8',
    }).trim();
  } catch (e) {
    pyOut = (e.stdout || '').trim() || e.message;
  }
  console.log(`[*] TG Daily: ${pyOut}`);
}

// ---- X (Twitter) Bind ----
async function bindX({ uid, authToken }, xAccount) {
  console.log(`[*] Bind X uid=${uid}`);

  const urlRes = await signedPost('/client/login/v1/xLoginUrl', {}, uid, authToken);
  console.log(`[*] xLoginUrl response: ${JSON.stringify(urlRes)}`);
  if (!urlRes?.data?.url) {
    console.log(`[-] xLoginUrl gagal`);
    return false;
  }

  const oauthUrl = urlRes.data.url;
  const urlObj = new URL(oauthUrl);
  const state = urlObj.searchParams.get('state');
  const xCookie = `auth_token=${xAccount.authToken}; ct0=${xAccount.ct0}`;
  const xHeaders = {
    'authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
    'cookie': xCookie,
    'x-csrf-token': xAccount.ct0,
    'user-agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'origin': 'https://x.com',
    'referer': 'https://x.com/',
  };

  // Step 1: GET authorize → dapat auth_code (JSON response)
  console.log(`[*] GET oauth X...`);
  const getRes = await fetch(`https://x.com/i/api/2/oauth2/authorize?${urlObj.searchParams.toString()}`, {
    method: 'GET',
    headers: { ...xHeaders, 'accept': 'application/json', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' },
  });
  const getData = await getRes.json().catch(() => ({}));
  console.log(`[*] GET status: ${getRes.status}, auth_code: ${getData?.auth_code ? getData.auth_code.slice(0, 10) + '...' : '(tidak ada)'}`);

  const authCode = getData?.auth_code;
  if (!authCode) {
    console.log(`[-] auth_code tidak dapat: ${JSON.stringify(getData).slice(0, 200)}`);
    return false;
  }

  // Step 2: POST approve dengan auth_code
  console.log(`[*] POST approve...`);
  const approveBody = new URLSearchParams({
    approval: 'true',
    code: authCode,
    consent_flow: 'web_consent',
  }).toString();

  const approveRes = await fetch('https://api.x.com/2/oauth2/authorize', {
    method: 'POST',
    headers: { ...xHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    body: approveBody,
  });
  const approveData = await approveRes.json().catch(() => ({}));
  console.log(`[*] POST status: ${approveRes.status}, body: ${JSON.stringify(approveData).slice(0, 200)}`);

  const redirectUri = approveData?.redirect_uri;
  if (!redirectUri) {
    console.log(`[-] redirect_uri tidak dapat`);
    return false;
  }

  const code = new URL(redirectUri).searchParams.get('code');
  if (!code) {
    console.log(`[-] code tidak ada di redirect_uri`);
    return false;
  }

  console.log(`[+] Code dapat!`);
  const loginRes = await signedPost('/client/login/v1/xLogin', { code, state }, uid, authToken);
  console.log(`[+] Bind X: ${JSON.stringify(loginRes?.data)}`);
  return !!loginRes?.data;
}

// ---- Follow @TheJoinCare via Twitter API ----
async function followOnX(xAccount) {
  const res = await fetch('https://api.twitter.com/1.1/friendships/create.json', {
    method: 'POST',
    headers: {
      'authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'cookie': `auth_token=${xAccount.authToken}; ct0=${xAccount.ct0}`,
      'x-csrf-token': xAccount.ct0,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'origin': 'https://x.com',
      'referer': 'https://x.com/',
    },
    body: new URLSearchParams({ screen_name: 'TheJoinCare' }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  const errors = data?.errors || [];
  if (errors.some(e => e.code === 327)) {
    console.log(`[~] Sudah follow @TheJoinCare, skip`);
    return;
  }
  if (!res.ok) {
    console.log(`[-] Follow gagal (${res.status}): ${JSON.stringify(data)}`);
    return;
  }
  console.log(`[+] Follow @TheJoinCare OK`);
}

// ---- X Version ----
const VERSION_FILE = 'version.json';

function loadSavedVersion() {
  try {
    return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function saveVersion(version) {
  const date = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(VERSION_FILE, JSON.stringify({ version, date }));
}

async function resolveXVersion(promptFn) {
  const today = new Date().toISOString().slice(0, 10);
  const saved = loadSavedVersion();

  if (saved) {
    if (saved.date === today) {
      console.log(`[~] Pakai version v${saved.version} (tersimpan hari ini)`);
      return saved.version;
    }
    const diffDays = Math.round((new Date(today) - new Date(saved.date)) / 86400000);
    const predicted = saved.version + diffDays;
    const input = await promptFn(`Task X version? [auto v${predicted}, enter=confirm / ketik manual]: `);
    const v = input === '' ? predicted : parseInt(input);
    saveVersion(v);
    return v;
  }

  const input = await promptFn('Task X version? (cek devtools payload completeTask): ');
  const v = parseInt(input);
  saveVersion(v);
  return v;
}

// ---- X Tasks ----
async function doXTasks({ uid, authToken }, taskInfo, xAccount, xVersion, dailyOnly = false) {
  const completedKeys = taskInfo?.twitterTask?.completedKeys || [];

  const tasks = [
    { task_id: 1, task_version: 1,        task_key: 'follow' },
    { task_id: 2, task_version: xVersion,  task_key: 'like' },
    { task_id: 3, task_version: xVersion,  task_key: 'retweet' },
    { task_id: 4, task_version: xVersion,  task_key: 'reply' },
  ];

  for (const t of tasks) {
    if (dailyOnly && t.task_key === 'follow') continue;
    if (completedKeys.includes(t.task_key)) {
      console.log(`[~] Task X ${t.task_key} sudah selesai, skip`);
      continue;
    }

    // Flow baru (user confirmation): startTask dulu → claimToken + waitSeconds,
    // baru completeTask pakai claim_token. startTask butuh check-in on-chain dulu.
    // Ada cooldown antar task X (X_CLAIM_COOLDOWN) — tunggu lalu coba lagi.
    let startRes;
    for (let attempt = 0; attempt < 30; attempt++) {
      startRes = await signedPost('/client/taskhall/v1/startTask', {
        task_id: t.task_id,
        task_version: t.task_version,
      }, uid, authToken);
      if (startRes?.code === 'X_CLAIM_COOLDOWN') {
        if (attempt % 3 === 0) console.log(`[~] startTask ${t.task_key}: cooldown, tunggu... (${attempt * 10}s)`);
        await new Promise(r => setTimeout(r, 10000));
        continue;
      }
      break;
    }
    if (startRes?.status !== true) {
      console.log(`[-] startTask ${t.task_key} gagal: ${JSON.stringify(startRes).slice(0, 200)}`);
      await new Promise(r => setTimeout(r, 1500));
      continue;
    }
    if (startRes?.data?.alreadyDone) {
      console.log(`[~] Task X ${t.task_key} sudah selesai (server), skip`);
      continue;
    }
    const claimToken = startRes?.data?.claimToken || startRes?.data?.claim_token || '';
    const waitSec = Number(startRes?.data?.waitSeconds ?? startRes?.data?.wait_seconds) || 0;
    console.log(`[*] startTask ${t.task_key} OK: token=${claimToken ? claimToken.slice(0, 8) + '...' : '(KOSONG!)'} wait=${waitSec}s`);

    if (t.task_key === 'follow') await followOnX(xAccount);

    if (waitSec > 0) {
      console.log(`[~] Task X ${t.task_key}: tunggu ${waitSec}s (countdown)...`);
      await new Promise(r => setTimeout(r, waitSec * 1000 + 2000));
    }

    const res = await signedPost('/client/taskhall/v1/completeTask', {
      platform: 'twitter',
      task_id: t.task_id,
      task_version: t.task_version,
      task_key: t.task_key,
      reply_text: '',
      claim_token: claimToken,
    }, uid, authToken);

    const ok = res?.status === true;
    console.log(`[${ok ? '+' : '-'}] Task X ${t.task_key}${ok ? '' : `: ${JSON.stringify(res)}`}`);
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ---- Prompt ----
function prompt(question) {
  return new Promise(resolve => {
    process.stdout.write(question);
    process.stdin.once('data', d => resolve(d.toString().trim()));
  });
}

// ---- Main ----
const ALL_KEYS = fs.readFileSync('wallet.txt', 'utf-8')
  .split('\n').map(l => l.trim()).filter(Boolean);

const ALL_SESSIONS = fs.existsSync('sessions.txt')
  ? fs.readFileSync('sessions.txt', 'utf-8').split('\n').map(l => l.trim()).filter(Boolean)
  : [];

const ALL_X_ACCOUNTS = (() => {
  if (!fs.existsSync('akun.txt')) return [];
  const lines = fs.readFileSync('akun.txt', 'utf-8').split('\n').map(l => l.trim()).filter(Boolean);
  const accounts = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    accounts.push({ authToken: lines[i], ct0: lines[i + 1] });
  }
  return accounts;
})();

(async () => {
  console.log(`\n===== JOINCARE BOT =====`);
  console.log(`Wallet: ${ALL_KEYS.length} | TG: ${ALL_SESSIONS.length} | X: ${ALL_X_ACCOUNTS.length}`);
  console.log(`\n  1. Satu akun\n  2. Semua akun\n  3. Dari akun X sampai akhir`);

  const mode = await prompt('\nMode (1/2/3): ');
  let indices = [];
  if (mode === '1') {
    const idx = parseInt(await prompt(`Akun ke? (1-${ALL_KEYS.length}): `)) - 1;
    indices = [idx];
  } else if (mode === '2') {
    indices = [...Array(ALL_KEYS.length).keys()];
  } else if (mode === '3') {
    const from = parseInt(await prompt(`Mulai dari akun ke? (1-${ALL_KEYS.length}): `)) - 1;
    indices = [...Array(ALL_KEYS.length).keys()].slice(from);
  } else {
    console.log('[-] Pilihan tidak valid.'); process.exit(1);
  }

  console.log(`\n  1. Semua task (skip yg sudah selesai)\n  2. Daily checkin aja\n  3. Konek X doang\n  4. X daily task aja (like/retweet/reply)\n  5. Checkin + X daily task\n  6. Daily TG chat\n  7. Rekonek X (ganti akun X, misal yg lama ke-suspen)`);
  const task = await prompt('\nTask (1/2/3/4/5/6/7): ');

  let xVersion = null;
  if (['1', '4', '5'].includes(task)) {
    xVersion = await resolveXVersion(prompt);
  }

  process.stdin.destroy();

  for (const i of indices) {
    const pk = ALL_KEYS[i];
    const session = ALL_SESSIONS[i];

    if (task === '6') {
      if (!session) { console.log(`[-] Session TG ${i + 1} tidak ada, skip`); }
      else { await sendTgDaily(session, i); }
      const delay = Math.floor(Math.random() * 12000) + 3000;
      console.log(`[~] Jeda ${(delay / 1000).toFixed(1)}s...`);
      await new Promise(r => setTimeout(r, delay));
      continue;
    }

    if (!pk) { console.log(`[-] Wallet ${i + 1} tidak ada`); continue; }

    try {
      const account = await connectWallet(pk);
      const taskInfo = await getTaskInfo(account);

      if (task === '1' || task === '2' || task === '5') {
        await checkIn(account, taskInfo);
      }

      if (task === '1') {
        if (taskInfo?.telegramTask?.status === 'COMPLETED') {
          console.log(`[~] Bind TG sudah selesai, skip`);
        } else if (!session) {
          console.log(`[-] Session TG ${i + 1} tidak ada, skip bind TG`);
        } else {
          await bindTelegram(account, session);
        }

        if (taskInfo?.twitterTask?.status === 'COMPLETED') {
          console.log(`[~] X tasks sudah selesai, skip`);
        } else {
          const xAccount = ALL_X_ACCOUNTS[i];
          if (!xAccount) {
            console.log(`[-] Akun X ${i + 1} tidak ada, skip X`);
          } else {
            const completedKeys = taskInfo?.twitterTask?.completedKeys || [];
            let canDoTasks = completedKeys.length > 0;
            if (!canDoTasks) canDoTasks = await bindX(account, xAccount);
            // JoinCare matiin koneksi X via API (X_API_DISABLED) — task X sekarang
            // "user confirmation", jadi claim tetap dicoba walau bind gagal.
            if (!canDoTasks) console.log(`[~] Bind X gagal/dimatikan, tetap coba claim task X (user confirmation)`);
            await doXTasks(account, taskInfo, xAccount, xVersion);
          }
        }
      } else if (task === '3') {
        if (taskInfo?.twitterTask?.status === 'COMPLETED') {
          console.log(`[~] X sudah terhubung & semua tasks selesai, skip`);
        } else {
          const xAccount = ALL_X_ACCOUNTS[i];
          if (!xAccount) console.log(`[-] Akun X ${i + 1} tidak ada, skip`);
          else await bindX(account, xAccount);
        }
      } else if (task === '7') {
        // Rekonek X: bind ulang pakai cookies akun X di akun.txt (slot yg sama).
        // Ganti dulu cookies akun lama (yg ke-suspen) di akun.txt pakai akun penggantinya.
        // Tidak skip walau twitterTask sudah COMPLETED — memang buat ganti akun.
        const xAccount = ALL_X_ACCOUNTS[i];
        if (!xAccount) {
          console.log(`[-] Akun X ${i + 1} tidak ada, skip`);
        } else {
          console.log(`[*] Rekonek X akun ${i + 1} (status X sebelumnya: ${taskInfo?.twitterTask?.status || '?'})`);
          const ok = await bindX(account, xAccount);
          console.log(ok ? `[+] Rekonek X akun ${i + 1} OK` : `[-] Rekonek X akun ${i + 1} gagal — cek response xLogin di atas`);
        }
      } else if (task === '4' || task === '5') {
        const xAccount = ALL_X_ACCOUNTS[i];
        if (!xAccount) {
          console.log(`[-] Akun X ${i + 1} tidak ada, skip`);
        } else {
          await doXTasks(account, taskInfo, xAccount, xVersion, true);
        }
      }
    } catch (err) {
      console.error(`[-] Error akun ${i + 1}:`, err.message);
    }

    await new Promise(r => setTimeout(r, 3000));
  }

  console.log('\n[+] Semua selesai!');
})();
