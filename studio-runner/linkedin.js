import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { readTab, updateCell, nowIST } from './sheets.js';
import { isRowDueNow } from './schedule.js';

const LINKEDIN_VERSION = (process.env.LINKEDIN_VERSION || '202611').trim();
const REDIRECT_URI = 'http://localhost:8787/callback';
const OUTPUT_ROOT = path.resolve('output');

export function isLinkedInConfigured() {
  return Boolean(
    (process.env.LINKEDIN_ACCESS_TOKEN || '').trim() &&
    (process.env.LINKEDIN_PERSON_URN || '').trim()
  );
}

export function getLinkedInTokenDaysLeft() {
  const issued = (process.env.LINKEDIN_TOKEN_ISSUED_AT || '').trim();
  if (!issued) return null;
  const elapsedDays = Math.floor((Date.now() - Date.parse(issued)) / (1000 * 60 * 60 * 24));
  if (Number.isNaN(elapsedDays)) return null;
  return Math.max(0, 60 - elapsedDays);
}

export function escapeLinkedInLittleText(text = '') {
  return String(text).replace(/[\\|{}@[\]()<>*_~]/g, (ch) => `\\${ch}`);
}

function liHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    'LinkedIn-Version': LINKEDIN_VERSION,
    'X-Restli-Protocol-Version': '2.0.0',
    ...extra,
  };
}

export async function runLinkedInOAuthFlow(clientId, clientSecret, openBrowserFn) {
  const state = crypto.randomBytes(12).toString('hex');
  const scope = encodeURIComponent('openid profile w_member_social');
  const authUrl =
    `https://www.linkedin.com/oauth/v2/authorization?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&state=${state}` +
    `&scope=${scope}`;

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url, 'http://localhost:8787');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const err = reqUrl.searchParams.get('error');
        const errDesc = reqUrl.searchParams.get('error_description');
        const returnedState = reqUrl.searchParams.get('state');
        const authCode = reqUrl.searchParams.get('code');

        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<h2>LinkedIn authorization cancelled</h2><p>${err}: ${errDesc || ''}</p><p>You can close this tab.</p>`);
          server.close();
          reject(new Error(`LinkedIn OAuth error: ${err} (${errDesc || ''})`));
          return;
        }
        if (!authCode || returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Invalid LinkedIn callback</h2><p>Please retry from Start_Astro_Studio.bat.</p>');
          server.close();
          reject(new Error('Invalid OAuth state or missing authorization code.'));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<div style="font-family:system-ui;padding:40px;background:#0b1628;color:#f2d694;text-align:center;">' +
          '<h1>LinkedIn Connected!</h1>' +
          '<p style="color:#eef2f7;">You can close this browser tab and return to the Astro Studio window.</p>' +
          '</div>'
        );
        server.close();
        resolve(authCode);
      } catch (e) {
        server.close();
        reject(e);
      }
    });

    server.on('error', (e) => reject(new Error(`Could not start local callback server on port 8787: ${e.message}`)));
    server.listen(8787, '127.0.0.1', () => {
      console.log('\nOpening LinkedIn sign-in in your browser...');
      console.log('If it does not open automatically, copy this link into your browser:\n' + authUrl + '\n');
      openBrowserFn(authUrl);
    });
  });

  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody.toString(),
  });
  const tokenJson = await tokenRes.json();
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(`LinkedIn token exchange failed: ${JSON.stringify(tokenJson).slice(0, 220)}`);
  }

  const accessToken = tokenJson.access_token;

  const meRes = await fetch('https://api.linkedin.com/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const meJson = await meRes.json();
  if (!meRes.ok || !meJson.sub) {
    throw new Error(
      `Could not read LinkedIn profile ID. Make sure "Sign In with LinkedIn using OpenID Connect" is added to your LinkedIn App. Response: ${JSON.stringify(meJson).slice(0, 180)}`
    );
  }

  return {
    accessToken,
    personUrn: `urn:li:person:${meJson.sub}`,
    profileName: meJson.name || meJson.email || meJson.sub,
    issuedAt: new Date().toISOString(),
  };
}

async function uploadImageBufferToLinkedIn(token, personUrn, bytes) {
  const initRes = await fetch('https://api.linkedin.com/rest/images?action=initializeUpload', {
    method: 'POST',
    headers: liHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      initializeUploadRequest: { owner: personUrn },
    }),
  });

  const initJson = await initRes.json();
  if (!initRes.ok || !initJson?.value?.uploadUrl || !initJson?.value?.image) {
    throw new Error(`LinkedIn image init failed (HTTP ${initRes.status}): ${JSON.stringify(initJson).slice(0, 200)}`);
  }

  const { uploadUrl, image: imageUrn } = initJson.value;

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'image/jpeg',
    },
    body: bytes,
  });

  if (!putRes.ok) {
    const errTxt = await putRes.text();
    throw new Error(`LinkedIn image binary upload failed (HTTP ${putRes.status}): ${errTxt.slice(0, 180)}`);
  }

  return imageUrn;
}

async function loadSlideBuffersForContent(contentId, libRow) {
  // 1) Local slides first (when running on Windows PC)
  const dir = path.join(OUTPUT_ROOT, contentId);
  if (fs.existsSync(dir)) {
    const localFiles = fs
      .readdirSync(dir)
      .filter((f) => /^slide-\d+\.jpg$/i.test(f))
      .sort();
    if (localFiles.length > 0) {
      return localFiles.map((f) => fs.readFileSync(path.join(dir, f)));
    }
  }

  // 2) Cloud fallback: download hosted JPEGs from GitHub Pages URLs in Content Library Col K
  const raw = (libRow['Rendered Asset URLs (JSON)'] || '').trim();
  if (!raw) return [];
  let urls = [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      urls = parsed.filter((u) => typeof u === 'string' && u.startsWith('https://'));
    }
  } catch {
    return [];
  }

  const buffers = [];
  for (const url of urls) {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Could not fetch hosted slide for LinkedIn (${url}, HTTP ${res.status})`);
    }
    buffers.push(Buffer.from(await res.arrayBuffer()));
  }
  return buffers;
}

async function publishSingleLinkedInRow(token, personUrn, row, libRow) {
  const id = row['Content ID'];
  const rawCopy = (libRow['LinkedIn Copy (Analytical)'] || '').trim();
  if (!rawCopy) {
    throw new Error('LinkedIn Copy is empty in Content Library.');
  }

  const commentary = escapeLinkedInLittleText(rawCopy.slice(0, 2950));
  const desiredFormat = (libRow['LinkedIn Format'] || 'Multi-Image').trim();
  const slideBuffers = await loadSlideBuffersForContent(id, libRow);
  const blogUrl = (row['Blog URL'] || '').trim();
  const blogTitle = (libRow['Blog Title'] || row['Seed Topic'] || 'The Astro Junction').trim();

  const postPayload = {
    author: personUrn,
    commentary,
    visibility: 'PUBLIC',
    distribution: {
      feedDistribution: 'MAIN_FEED',
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };

  if (desiredFormat === 'Blog Link Card' && blogUrl.startsWith('http')) {
    let thumbUrn;
    if (slideBuffers.length > 0) {
      console.log('  -> Uploading link card thumbnail to LinkedIn...');
      thumbUrn = await uploadImageBufferToLinkedIn(token, personUrn, slideBuffers[0]);
    }
    postPayload.content = {
      article: {
        source: blogUrl,
        title: blogTitle.slice(0, 200),
        description: (row['Seed Topic'] || '').slice(0, 240),
        ...(thumbUrn ? { thumbnail: thumbUrn } : {}),
      },
    };
  } else if (desiredFormat !== 'Text Only' && slideBuffers.length > 0) {
    const slidesToUpload = desiredFormat === 'Single Image' ? slideBuffers.slice(0, 1) : slideBuffers.slice(0, 9);
    console.log(`  -> Uploading ${slidesToUpload.length} slide image(s) to LinkedIn...`);
    const uploadedUrns = [];
    for (let i = 0; i < slidesToUpload.length; i++) {
      const urn = await uploadImageBufferToLinkedIn(token, personUrn, slidesToUpload[i]);
      uploadedUrns.push({ urn, idx: i + 1 });
    }

    if (uploadedUrns.length === 1) {
      postPayload.content = {
        media: {
          title: blogTitle.slice(0, 200),
          id: uploadedUrns[0].urn,
        },
      };
    } else {
      postPayload.content = {
        multiImage: {
          images: uploadedUrns.map((u) => ({
            id: u.urn,
            altText: `${row['Seed Topic']} — Slide ${u.idx}`.slice(0, 280),
          })),
        },
      };
    }
  }

  console.log('  -> Publishing post to LinkedIn...');
  const res = await fetch('https://api.linkedin.com/rest/posts', {
    method: 'POST',
    headers: liHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(postPayload),
  });

  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`LinkedIn publish failed (HTTP ${res.status}): ${errTxt.slice(0, 260)}`);
  }

  const postId = res.headers.get('x-restli-id') || res.headers.get('X-RestLi-Id') || 'published';
  const liveUrl = postId.startsWith('urn:') ? `https://www.linkedin.com/feed/update/${postId}` : postId;
  return { postId, liveUrl };
}

export async function runPublishLinkedIn(options = {}) {
  if (!isLinkedInConfigured()) {
    console.log('[Skip] LinkedIn is not connected yet (use Option 8 in the menu).');
    return 0;
  }

  const daysLeft = getLinkedInTokenDaysLeft();
  if (daysLeft !== null && daysLeft <= 7) {
    console.log(`\n[REMINDER] Your LinkedIn token expires in ${daysLeft} day(s). Use Option 8 to renew + Option 4 to sync cloud.\n`);
  }

  const token = process.env.LINKEDIN_ACCESS_TOKEN.trim();
  const personUrn = process.env.LINKEDIN_PERSON_URN.trim();

  const queue = await readTab('Content Queue');
  const library = await readTab('Content Library');

  const approvedRows = queue.items.filter((r) => {
    const approved = (r['LinkedIn Approval'] || '').toLowerCase() === 'yes';
    const status = (r['LinkedIn Status'] || '').toLowerCase();
    const alreadyHasId = Boolean((r['LinkedIn Post ID / URL'] || '').trim());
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
      console.log(`[LinkedIn] [Scheduled] ${r['Content ID']} waiting until ${sched.label}`);
      continue;
    }
    eligible.push(r);
  }

  if (eligible.length === 0) {
    console.log('[LinkedIn] No approved posts due to publish right now (Col O = Yes).');
    return 0;
  }

  console.log(`\n[LinkedIn] Found ${eligible.length} approved row(s) due to publish...`);
  let publishedCount = 0;

  for (const row of eligible) {
    const id = row['Content ID'];
    const rowNum = row._rowNumber;
    const libRow = library.items.find((l) => l['Content ID'] === id);

    console.log(`\n[${id}] Preparing LinkedIn post: ${row['Seed Topic']}`);
    if (!libRow) {
      await updateCell('Content Queue', 'S', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, 'LinkedIn Error: Row not found in Content Library');
      continue;
    }

    try {
      await updateCell('Content Queue', 'S', rowNum, 'Publishing');
      const { liveUrl } = await publishSingleLinkedInRow(token, personUrn, row, libRow);
      await updateCell('Content Queue', 'W', rowNum, liveUrl);
      await updateCell('Content Queue', 'S', rowNum, 'Published');
      await updateCell('Content Queue', 'Z', rowNum, `LinkedIn Published OK at ${nowIST()} IST`);
      console.log(`[OK] [${id}] Live on LinkedIn: ${liveUrl}`);
      publishedCount++;
    } catch (err) {
      console.error(`[ERROR] [${id}]`, err.message);
      await updateCell('Content Queue', 'S', rowNum, 'Failed');
      await updateCell('Content Queue', 'Z', rowNum, `LinkedIn Error: ${err.message.slice(0, 220)}`);
    }
  }

  return publishedCount;
}

if (process.argv[1]?.endsWith('linkedin.js')) {
  runPublishLinkedIn().catch((err) => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}
