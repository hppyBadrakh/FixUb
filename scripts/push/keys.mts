// `npm run push:keys`: a new VAPID key pair for push notifications. Prints it once; put it in
// .env.local (local) or as Cloudflare secrets (production). See "Push notifications" in README.md.
import { generateVapidKeys } from "../../src/server/web-push";

const { publicKey, privateKey } = await generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
