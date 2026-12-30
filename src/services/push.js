// Web push to every subscription in the `subscriptions` collection. This server only
// sends; whatever front end the operator uses owns subscribing (it writes
// { endpoint, keys: { p256dh, auth } } documents to the same collection).
const webpush = require('web-push');

function createPushService({ db, vapid }) {
  if (!vapid) return null;
  webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  const subs = db.collection('subscriptions');

  return {
    async send({ title, body, url, type, originator }) {
      const list = await subs.find({}).toArray();
      const payload = JSON.stringify({ title, body, url, type, originator });
      let sent = 0, pruned = 0;
      await Promise.all(list.map(async sub => {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
          sent++;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) {
            await subs.deleteOne({ _id: sub._id });
            pruned++;
          } else {
            console.error('webpush send failed:', e.message);
          }
        }
      }));
      return { sent, pruned };
    },
  };
}

module.exports = { createPushService };
