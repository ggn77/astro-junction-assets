import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { readTab, updateCell, nowIST } from './sheets.js';
import { isRowDueNow } from './schedule.js';

const GRAPH_VERSION = (process.env.META_GRAPH_VERSION || 'v27.0').trim();
const FB_GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const IG_GRAPH_BASE = `https://graph.instagram.com/${GRAPH_VERSION}`;
const ENV_PATH = path.resolve('.env');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function updateEnvKeysInPlace(updates) {
  try {
    if (!fs.existsSync(ENV_PATH)) return;
    const existing = fs.readFileSync(ENV_PATH, 'utf8');
    const map = new Map();
    for (const line of existing.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq > 0) map.set(t.slice(0, eq).trim(), t.slice(eq + 1).trim());
    }
    for (const [k, v] of Object.entries(updates)) {
      if (v !== undefined && v !== null) {
        map.set(k, String(v));
        process.env[k] = String(v);
      }
    }
    const out = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    fs.writeFileSync(ENV_PATH, out, 'utf8');
  } catch {
    // Non-fatal in cloud runner
  }
}

export function isFacebookConfigured() {
  return Boolean(
    (process.env.META_FB_PAGE_ID || '').trim() &&
    (process.env.META_FB_PAGE_TOKEN || '').trim()
  );
}

export function getInstagramApiMode() {
  const explicit = (process.env.META_IG_API_MODE || '').trim();
  if (['unified_login', 'instagram_login', 'facebook_login'].includes(explicit)) {
    return explicit;
  }
  const directTok = (process.env.META_IG_TOKEN || '').trim();
  if (directTok && !directTok.startsWith('EAA')) return 'instagram_login';
  return 'facebook_login';
}

export function isInstagramConfigured() {
  const id = (process.env.META_IG_USER_ID || '').trim();
  const tok = getActiveInstagramToken();
  return Boolean(id && tok);
}

function getActiveInstagramToken() {
  const mode = getInstagramApiMode();
  if (mode === 'unified_login' || mode === 'instagram_login') {
    return (process.env.META_IG_TOKEN || '').trim();
  }
  return (process.env.META_IG_TOKEN || process.env.META_USER_TOKEN || process.env.META_FB_PAGE_TOKEN || '').trim();
}

export function getInstagramTokenDaysLeft() {
  const mode = getInstagramApiMode();
  if (mode === 'unified_login') return null;
  if (mode === 'instagram_login') {
    const issued = (process.env.META_IG_TOKEN_ISSUED_AT || '').trim();
    if (!issued) return null;
    const elapsed = Math.floor((Date.now() - Date.parse(issued)) / (1000 * 60 * 60 * 24));
    if (Number.isNaN(elapsed)) return null;
    return Math.max(0, 60 - elapsed);
  }
  if ((process.env.META_TOKEN_TYPE || '').trim() === 'system') return null;
  const issued = (process.env.META_TOKEN_ISSUED_AT || '').trim();
  if (!issued) return null;
  const elapsed = Math.floor((Date.now() - Date.parse(issued)) / (1000 * 60 * 60 * 24));
  if (Number.isNaN(elapsed)) return null;
  return Math.max(0, 60 - elapsed);
}

async function apiRequest(baseUrl, endpoint, { method = 'GET', params = {} } = {}) {
  const url = new URL(`${baseUrl}/${endpoint.replace(/^\//, '')}`);
  const options = { method };

  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  } else {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) body.set(k, String(v));
    }
    options.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    options.body = body.toString();
  }

  const res = await fetch(url.toString(), options);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Meta API returned non-JSON (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }

  if (!res.ok || json.error) {
    const errObj = json.error || {};
    const detail = errObj.error_user_msg || errObj.message || text.slice(0, 200);
    const code = errObj.code ? ` [code ${errObj.code}]` : '';
    throw new Error(`Meta API${code}: ${detail}`);
  }

  return json;
}

export async function verifyInstagramTokenAuto(igToken) {
  let unifiedErr = null;

  try {
    const res = await apiRequest(FB_GRAPH_BASE, '/me/assigned_instagram_accounts', {
      method: 'GET',
      params: { fields: 'id,username', limit: 50, access_token: igToken },
    });
    const list = Array.isArray(res.data) ? res.data : [];
    if (list.length > 0) {
      return {
        mode: 'unified_login',
        accounts: list.map((a) => ({ userId: String(a.id), username: String(a.username || a.id) })),
      };
    }
    unifiedErr = 'Unified Login token is valid, but /me/assigned_instagram_accounts returned 0 accounts.';
  } catch (err) {
    unifiedErr = err.message;
  }

  try {
    const res = await apiRequest(IG_GRAPH_BASE, '/me', {
      method: 'GET',
      params: { fields: 'user_id,username,account_type', access_token: igToken },
    });
    const info = Array.isArray(res.data) ? res.data[0] : res;
    const userId = String(info?.user_id || info?.id || '').trim();
    if (userId) {
      return {
        mode: 'instagram_login',
        accounts: [{ userId, username: String(info?.username || userId) }],
      };
    }
  } catch {
    // Fall through
  }

  throw new Error(
    `Could not discover an Instagram account from that token.\n  Details: ${unifiedErr}`
  );
}

export async function tryAutoRefreshInstagramDirectToken() {
  if (getInstagramApiMode() !== 'instagram_login') return;
  const token = (process.env.META_IG_TOKEN || '').trim();
  const issued = (process.env.META_IG_TOKEN_ISSUED_AT || '').trim();
  if (!token || !issued) return;

  const ageHours = (Date.now() - Date.parse(issued)) / (1000 * 60 * 60);
  if (Number.isNaN(ageHours) || ageHours < 24 * 30 || ageHours >= 24 * 60) return;

  try {
    console.log('  -> Auto-refreshing Instagram 60-day token...');
    const res = await apiRequest('https://graph.instagram.com', '/refresh_access_token', {
      method: 'GET',
      params: { grant_type: 'ig_refresh_token', access_token: token },
    });
    if (res.access_token) {
      updateEnvKeysInPlace({
        META_IG_TOKEN: res.access_token,
        META_IG_TOKEN_ISSUED_AT: new Date().toISOString(),
      });
      console.log('  [OK] Instagram token auto-refreshed for another 60 days!');
    }
  } catch (err) {
    console.log(`  [Note] Instagram auto-refresh skipped (${err.message.slice(0, 100)}).`);
  }
}

export async function exchangeForLongLivedUserToken(appId, appSecret, shortToken) {
  const data = await apiRequest(FB_GRAPH_BASE, '/oauth/access_token', {
    method: 'GET',
    params: {
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortToken,
    },
  });
  if (!data.access_token) {
    throw new Error('Meta did not return a long-lived access_token.');
  }
  return data.access_token;
}

export async function discoverMetaPages(userOrSystemToken) {
  const data = await apiRequest(FB_GRAPH_BASE, '/me/accounts', {
    method: 'GET',
    params: {
      fields: 'id,name,access_token,instagram_business_account{id,username}',
      limit: 50,
      access_token: userOrSystemToken,
    },
  });
  return Array.isArray(data.data) ? data.data : [];
}

function parseHttpsAssetUrls(libRow) {
  const raw = (libRow['Rendered Asset URLs (JSON)'] || '').trim();
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((u) => typeof u === 'string' && u.startsWith('https://'));
  } catch {
    return [];
  }
}

async function waitForIgContainer(igBase, containerId, accessToken) {
  for (let attempt = 1; attempt <= 20; attempt++) {
    const statusRes = await apiRequest(igBase, `/${containerId}`, {
      method: 'GET',
      params: { fields: 'status_code,status', access_token: accessToken },
    });
    const code = (statusRes.status_code || '').toUpperCase();
    if (code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Instagram container ${containerId} failed (${code}): ${statusRes.status || 'check public JPEG URL'}`);
    }
    await sleep(2000);
  }
  throw new Error(`Instagram container ${containerId} timed out waiting for FINISHED.`);
}

async function publishSingleInstagramRow(igBase, igUserId, token, row, libRow) {
  const urls = parseHttpsAssetUrls(libRow);
  if (urls.length === 0) {
    throw new Error('No public HTTPS JPEG URLs found in Content Library (Col K). Make sure GitHub Pages hosting is connected and slides are uploaded.');
  }

  const captionBody = (libRow['Instagram Caption'] || '').trim();
  const hashtags = (libRow['Instagram Hashtags'] || '').trim();
  const fullCaption = [captionBody, hashtags].filter(Boolean).join('\n\n').slice(0, 2190);

  let creationId;

  if (urls.length === 1) {
    console.log('  -> Creating single-image Instagram container...');
    const res = await apiRequest(igBase, `/${igUserId}/media`, {
      method: 'POST',
      params: { image_url: urls[0], caption: fullCaption, access_token: token },
    });
    creationId = res.id;
    await waitForIgContainer(igBase, creationId, token);
  } else {
    const slides = urls.slice(0, 10);
    console.log(`  -> Creating ${slides.length} Instagram carousel child containers...`);
    const childIds = [];
    for (let i = 0; i < slides.length; i++) {
      const child = await apiRequest(igBase, `/${igUserId}/media`, {
        method: 'POST',
        params: { image_url: slides[i], is_carousel_item: 'true', access_token: token },
      });
      await waitForIgContainer(igBase, child.id, token);
      childIds.push(child.id);
      console.log(`     [OK] Slide ${i + 1}/${slides.length} ready`);
    }

    console.log('  -> Creating parent Instagram carousel container...');
    const parent = await apiRequest(igBase, `/${igUserId}/media`, {
      method: 'POST',
      params: {
        media_type: 'CAROUSEL',
        children: childIds.join(','),
        caption: fullCaption,
        access_token: token,
      },
    });
    creationId = parent.id;
    await waitForIgContainer(igBase, creationId, token);
  }

  console.log('  -> Publishing to Instagram...');
  const pubRes = await apiRequest(igBase, `/${igUserId}/media_publish`, {
    method: 'POST',
    params: { creation_id: creationId, access_token: token },
  });

  const mediaId = pubRes.id;
  let liveUrl = mediaId;
  try {
    const info = await apiRequest(igBase, `/${mediaId}`, {
      method: 'GET',
      params: { fields: 'permalink', access_token: token },
    });
    if (info.permalink) liveUrl = info.permalink;
  } catch {
    // Keep mediaId
  }
  return { mediaId, liveUrl };
}

export async function runPublishInstagram(options = {}) {
  if (!isInstagramConfigured()) {
    console.log('[Skip] Instagram is not connected yet (use Option 6 in the menu).');
    return 0;
  }

  await tryAutoRefreshInstagramDirectToken();

  const daysLeft = getInstagramTokenDaysLeft();
  if (daysLeft !== null && daysLeft <= 7) {
    console.log(`\n[REMINDER] Your Instagram token expires in ${daysLeft} day(s). Pick Option 6 to renew.\n`);
  }

  const mode = getInstagramApiMode();
  const igBase = mode === 'instagram_login' ? IG_GRAPH_BASE : FB_GRAPH_BASE;
  const igUserId = process.env.META_IG_USER_ID.trim();
  const token = getActiveInstagramToken();

  const queue = await readTab('Content Queue');
  const library = await readTab('Content Library');

  const approvedRows = queue.items.filter((r) => {
    const approved = (r['Instagram Approval'] || '').toLowerCase() === 'yes';
    const status = (r['Instagram Status'] || '').toLowerCase();
    const alreadyHasId = Boolean((r['Instagram Post ID / URL'] || '').trim());
    return (
      r['Content ID'] &&
      approved &&
      !alreadyHasId &&
      status !== 'published' &&
      status !== 'publishing' &&
      status !== 'skipped'
    );
  });

  const eligible = [];
  for (const r of approvedRows) {
    const sched = isRowDueNow(r, options.respectSchedule);
    if (!sched.due) {
      console.log(`[Instagram] [Scheduled] ${r['Content ID']} waiting until ${sched.label}`);
      continue;
    }
    eligible.push(r);
  }

  if (eligible.length === 0) {
    console.log('[Instagram] No approved posts due to publish right now (Col P = Yes).');
    return 0;
  }

  const modeLabel =
    mode === 'unified_login'
      ? 'Instagram Unified Login (graph.facebook.com)'
      : mode === 'instagram_login'
        ? 'Instagram Login (graph.instagram.com)'
        : 'Facebook Graph';

  console.log(`\n[Instagram] Found ${eligible.length} approved row(s) due via ${modeLabel}...`);
  let publishedCount = 0;

  for (const row of eligible) {
    const id = row['Content ID'];
    const rowNum = row._rowNumber;
    const libRow = library.items.find((l) => l['Content ID'] === id);

    console.log(`\n[${id}] Preparing Instagram post: ${row['Seed Topic']}`);
    if (!libRow) {
      await updateCell('Content Queue', 'T', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, 'IG Error: Row not found in Content Library');
      continue;
    }

    try {
      await updateCell('Content Queue', 'T', rowNum, 'Publishing');
      const { liveUrl } = await publishSingleInstagramRow(igBase, igUserId, token, row, libRow);
      await updateCell('Content Queue', 'X', rowNum, liveUrl);
      await updateCell('Content Queue', 'T', rowNum, 'Published');
      await updateCell('Content Queue', 'Z', rowNum, `Instagram Published OK at ${nowIST()} IST`);
      console.log(`[OK] [${id}] Live on Instagram: ${liveUrl}`);
      publishedCount++;
    } catch (err) {
      console.error(`[ERROR] [${id}]`, err.message);
      await updateCell('Content Queue', 'T', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, `IG Error: ${err.message.slice(0, 220)}`);
    }
  }

  return publishedCount;
}

async function publishSingleFacebookRow(pageId, pageToken, row, libRow) {
  const fbCopy = (libRow['Facebook Page Copy'] || '').trim();
  if (!fbCopy) {
    throw new Error('Facebook Page Copy is empty in Content Library.');
  }

  const urls = parseHttpsAssetUrls(libRow);
  const blogUrl = (row['Blog URL'] || '').trim();
  let postId;

  if (urls.length === 0) {
    console.log('  -> Publishing text post to Facebook Page...');
    const res = await apiRequest(FB_GRAPH_BASE, `/${pageId}/feed`, {
      method: 'POST',
      params: {
        message: fbCopy,
        ...(blogUrl.startsWith('https://') ? { link: blogUrl } : {}),
        access_token: pageToken,
      },
    });
    postId = res.id;
  } else if (urls.length === 1) {
    console.log('  -> Publishing single-image post to Facebook Page...');
    const res = await apiRequest(FB_GRAPH_BASE, `/${pageId}/photos`, {
      method: 'POST',
      params: { url: urls[0], caption: fbCopy, published: 'true', access_token: pageToken },
    });
    postId = res.post_id || res.id;
  } else {
    const slides = urls.slice(0, 10);
    console.log(`  -> Uploading ${slides.length} unpublished photo(s) to Facebook Page...`);
    const attached = [];
    for (let i = 0; i < slides.length; i++) {
      const photoRes = await apiRequest(FB_GRAPH_BASE, `/${pageId}/photos`, {
        method: 'POST',
        params: { url: slides[i], published: 'false', access_token: pageToken },
      });
      attached.push({ media_fbid: photoRes.id });
    }

    console.log('  -> Publishing multi-photo post to Facebook Page...');
    const feedRes = await apiRequest(FB_GRAPH_BASE, `/${pageId}/feed`, {
      method: 'POST',
      params: {
        message: fbCopy,
        attached_media: JSON.stringify(attached),
        access_token: pageToken,
      },
    });
    postId = feedRes.id;
  }

  let liveUrl = `https://www.facebook.com/${postId}`;
  try {
    const info = await apiRequest(FB_GRAPH_BASE, `/${postId}`, {
      method: 'GET',
      params: { fields: 'permalink_url', access_token: pageToken },
    });
    if (info.permalink_url) liveUrl = info.permalink_url;
  } catch {
    // Keep default link
  }

  return { postId, liveUrl };
}

export async function runPublishFacebookPage(options = {}) {
  if (!isFacebookConfigured()) {
    console.log('[Skip] Facebook Page is not connected yet (use Option 7 in the menu).');
    return 0;
  }

  const pageId = process.env.META_FB_PAGE_ID.trim();
  const pageToken = process.env.META_FB_PAGE_TOKEN.trim();

  const queue = await readTab('Content Queue');
  const library = await readTab('Content Library');

  const approvedRows = queue.items.filter((r) => {
    const approved = (r['Facebook Approval'] || '').toLowerCase() === 'yes';
    const status = (r['Facebook Status'] || '').toLowerCase();
    const alreadyHasId = Boolean((r['Facebook Post ID / URL'] || '').trim());
    return (
      r['Content ID'] &&
      approved &&
      !alreadyHasId &&
      status !== 'published' &&
      status !== 'publishing' &&
      status !== 'skipped'
    );
  });

  const eligible = [];
  for (const r of approvedRows) {
    const sched = isRowDueNow(r, options.respectSchedule);
    if (!sched.due) {
      console.log(`[Facebook Page] [Scheduled] ${r['Content ID']} waiting until ${sched.label}`);
      continue;
    }
    eligible.push(r);
  }

  if (eligible.length === 0) {
    console.log('[Facebook Page] No approved posts due to publish right now (Col Q = Yes).');
    return 0;
  }

  console.log(`\n[Facebook Page] Found ${eligible.length} approved row(s) due to publish...`);
  let publishedCount = 0;

  for (const row of eligible) {
    const id = row['Content ID'];
    const rowNum = row._rowNumber;
    const libRow = library.items.find((l) => l['Content ID'] === id);

    console.log(`\n[${id}] Preparing Facebook Page post: ${row['Seed Topic']}`);
    if (!libRow) {
      await updateCell('Content Queue', 'U', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, 'FB Error: Row not found in Content Library');
      continue;
    }

    try {
      await updateCell('Content Queue', 'U', rowNum, 'Publishing');
      const { liveUrl } = await publishSingleFacebookRow(pageId, pageToken, row, libRow);
      await updateCell('Content Queue', 'Y', rowNum, liveUrl);
      await updateCell('Content Queue', 'U', rowNum, 'Published');
      await updateCell('Content Queue', 'Z', rowNum, `Facebook Page Published OK at ${nowIST()} IST`);
      console.log(`[OK] [${id}] Live on Facebook Page: ${liveUrl}`);
      publishedCount++;
    } catch (err) {
      console.error(`[ERROR] [${id}]`, err.message);
      await updateCell('Content Queue', 'U', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, `FB Error: ${err.message.slice(0, 220)}`);
    }
  }

  return publishedCount;
}

if (process.argv[1]?.endsWith('meta.js')) {
  (async () => {
    await runPublishInstagram();
    await runPublishFacebookPage();
  })().catch((err) => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}
