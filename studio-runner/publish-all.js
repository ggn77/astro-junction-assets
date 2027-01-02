import './env.js';
import { nowIST } from './sheets.js';
import { shouldRespectSchedule } from './schedule.js';
import { runPublishLinkedIn } from './linkedin.js';
import { runPublishInstagram, runPublishFacebookPage } from './meta.js';

export async function runPublishAll(options = {}) {
  const respect = shouldRespectSchedule(options.respectSchedule);
  console.log(`\n=== CHECKING APPROVED POSTS (${nowIST()} IST | Mode: ${respect ? 'Scheduled Date/Time' : 'Immediate'}) ===`);
  const li = await runPublishLinkedIn({ respectSchedule: respect });
  const ig = await runPublishInstagram({ respectSchedule: respect });
  const fb = await runPublishFacebookPage({ respectSchedule: respect });
  console.log(`\n=== SUMMARY: Published LinkedIn=${li}, Instagram=${ig}, Facebook Page=${fb} ===`);
  return { li, ig, fb };
}

if (process.argv[1]?.endsWith('publish-all.js')) {
  runPublishAll().catch((err) => {
    console.error('Publish All failed:', err.message);
    process.exit(1);
  });
}
